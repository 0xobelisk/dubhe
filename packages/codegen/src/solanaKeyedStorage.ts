export const keyedStorageProgram = `use solana_program::{
    account_info::AccountInfo, entrypoint::ProgramResult, hash::hash, log::sol_log_data,
    program::{invoke, invoke_signed}, program_error::ProgramError, pubkey::Pubkey,
    rent::Rent, system_instruction, system_program, sysvar::Sysvar,
};

const DOMAIN: &[u8] = b"dubhe:v2";
const DISCRIMINATOR: &[u8; 8] = b"DUBHERC2";
const VERSION: u8 = 2;
const IDENTITY: usize = 41;

pub(crate) struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    pub(crate) fn new(bytes: &'a [u8]) -> Self { Self(bytes) }
    fn take(&mut self, length: usize) -> Result<&'a [u8], ProgramError> {
        if length > self.0.len() { return Err(ProgramError::InvalidAccountData); }
        let (bytes, remaining) = self.0.split_at(length);
        self.0 = remaining;
        Ok(bytes)
    }
    pub(crate) fn fixed<const N: usize>(&mut self) -> Result<[u8; N], ProgramError> {
        self.take(N)?.try_into().map_err(|_| ProgramError::InvalidAccountData)
    }
    pub(crate) fn finish(self) -> ProgramResult {
        if !self.0.is_empty() { return Err(ProgramError::InvalidAccountData); }
        Ok(())
    }
    pub(crate) fn boolean(&mut self) -> Result<bool, ProgramError> {
        match self.fixed::<1>()?[0] {
            0 => Ok(false), 1 => Ok(true), _ => Err(ProgramError::InvalidAccountData)
        }
    }
    pub(crate) fn ascii(&mut self, min: usize, max: usize) -> Result<String, ProgramError> {
        let size = u32::from_le_bytes(self.fixed()?) as usize;
        if size < min || size > max { return Err(ProgramError::InvalidAccountData); }
        let text = self.take(size)?;
        if !text.is_ascii() { return Err(ProgramError::InvalidAccountData); }
        String::from_utf8(text.to_vec()).map_err(|_| ProgramError::InvalidAccountData)
    }
    pub(crate) fn vector_u32(&mut self, max: usize) -> Result<Vec<u32>, ProgramError> {
        let size = u32::from_le_bytes(self.fixed()?) as usize;
        if size > max || size > self.0.len() / 4 { return Err(ProgramError::InvalidAccountData); }
        (0..size).map(|_| Ok(u32::from_le_bytes(self.fixed()?))).collect()
    }
}

pub(crate) fn write_ascii(output: &mut Vec<u8>, value: &str, min: usize, max: usize) -> ProgramResult {
    if !value.is_ascii() || value.len() < min || value.len() > max {
        return Err(ProgramError::InvalidInstructionData);
    }
    output.extend_from_slice(&(value.len() as u32).to_le_bytes());
    output.extend_from_slice(value.as_bytes());
    Ok(())
}

pub(crate) fn write_vector_u32(output: &mut Vec<u8>, values: &[u32], max: usize) -> ProgramResult {
    if values.len() > max { return Err(ProgramError::InvalidInstructionData); }
    output.extend_from_slice(&(values.len() as u32).to_le_bytes());
    for value in values { output.extend_from_slice(&value.to_le_bytes()); }
    Ok(())
}

pub(crate) struct Slot<'a> {
    pub resource: &'a [u8],
    pub owner: &'a Pubkey,
    pub key: &'a [u8],
    pub capacity: usize,
}

impl Slot<'_> {
    fn assert_address(&self, program: &Pubkey, account: &AccountInfo) -> Result<u8, ProgramError> {
        let resource = hash(self.resource);
        let key = hash(self.key);
        let (expected, bump) = Pubkey::find_program_address(
            &[DOMAIN, resource.as_ref(), self.owner.as_ref(), key.as_ref()], program);
        if account.key != &expected { return Err(ProgramError::InvalidSeeds); }
        Ok(bump)
    }

    fn size(&self) -> usize { IDENTITY + self.key.len() + 2 + self.capacity }

    pub(crate) fn load(&self, program: &Pubkey, account: &AccountInfo) -> Result<Option<Vec<u8>>, ProgramError> {
        self.assert_address(program, account)?;
        if account.owner == &system_program::id() && account.data_is_empty() { return Ok(None); }
        if account.owner != program || account.data_len() != self.size() {
            return Err(ProgramError::InvalidAccountData);
        }
        let data = account.try_borrow_data()?;
        let key_end = IDENTITY + self.key.len();
        if &data[..8] != DISCRIMINATOR || data[8] != VERSION ||
            &data[9..IDENTITY] != self.owner.as_ref() || &data[IDENTITY..key_end] != self.key
        {
            return Err(ProgramError::InvalidAccountData);
        }
        let start = key_end + 2;
        let length = u16::from_le_bytes([data[key_end], data[key_end + 1]]) as usize;
        if length > self.capacity || data[start + length..].iter().any(|&byte| byte != 0) {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Some(data[start..start + length].to_vec()))
    }

    fn store(&self, account: &AccountInfo, payload: &[u8]) -> ProgramResult {
        if payload.len() > self.capacity || account.data_len() != self.size() {
            return Err(ProgramError::InvalidAccountData);
        }
        let mut data = account.try_borrow_mut_data()?;
        let end = IDENTITY + self.key.len();
        data.fill(0);
        data[..8].copy_from_slice(DISCRIMINATOR);
        data[8] = VERSION;
        data[9..IDENTITY].copy_from_slice(self.owner.as_ref());
        data[IDENTITY..end].copy_from_slice(self.key);
        data[end..end + 2].copy_from_slice(&(payload.len() as u16).to_le_bytes());
        data[end + 2..end + 2 + payload.len()].copy_from_slice(payload);
        Ok(())
    }

    fn create<'a>(&self, program: &Pubkey, payer: &AccountInfo<'a>, account: &AccountInfo<'a>,
        system: &AccountInfo<'a>, payload: &[u8]) -> ProgramResult {
        if !payer.is_signer { return Err(ProgramError::MissingRequiredSignature); }
        if !payer.is_writable || !account.is_writable || system.key != &system_program::id() {
            return Err(ProgramError::InvalidAccountData);
        }
        let bump = [self.assert_address(program, account)?];
        if account.owner != &system_program::id() || !account.data_is_empty() {
            return Err(ProgramError::AccountAlreadyInitialized);
        }
        let resource = hash(self.resource);
        let key = hash(self.key);
        let seeds: &[&[u8]] = &[DOMAIN, resource.as_ref(), self.owner.as_ref(), key.as_ref(), &bump];
        let rent = Rent::get()?.minimum_balance(self.size()).max(1);
        let missing = rent.saturating_sub(account.lamports());
        if missing != 0 {
            invoke(&system_instruction::transfer(payer.key, account.key, missing),
                &[payer.clone(), account.clone(), system.clone()])?;
        }
        invoke_signed(&system_instruction::allocate(account.key, self.size() as u64),
            &[account.clone(), system.clone()], &[seeds])?;
        invoke_signed(&system_instruction::assign(account.key, program),
            &[account.clone(), system.clone()], &[seeds])?;
        self.store(account, payload)
    }

    fn emit_set(&self, payload: &[u8]) {
        sol_log_data(&[DOMAIN, self.resource, self.owner.as_ref(), self.key, &[0], payload]);
    }

    pub(crate) fn insert<'a>(&self, program: &Pubkey, payer: &AccountInfo<'a>, account: &AccountInfo<'a>,
        system: &AccountInfo<'a>, payload: &[u8]) -> ProgramResult {
        if payer.key != self.owner { return Err(ProgramError::IllegalOwner); }
        self.create(program, payer, account, system, payload)?;
        self.emit_set(payload);
        Ok(())
    }

    pub(crate) fn replace(&self, program: &Pubkey, payer: &AccountInfo, account: &AccountInfo,
        payload: &[u8]) -> ProgramResult {
        if !payer.is_signer || payer.key != self.owner { return Err(ProgramError::MissingRequiredSignature); }
        if !account.is_writable || self.load(program, account)?.is_none() {
            return Err(ProgramError::InvalidAccountData);
        }
        self.store(account, payload)?;
        self.emit_set(payload);
        Ok(())
    }

    pub(crate) fn transfer<'a>(&self, program: &Pubkey, payer: &AccountInfo<'a>, source: &AccountInfo<'a>,
        target: &AccountInfo<'a>, system: &AccountInfo<'a>, recipient: &Pubkey) -> ProgramResult {
        if !payer.is_signer || payer.key != self.owner { return Err(ProgramError::MissingRequiredSignature); }
        if payer.key == recipient || recipient == &Pubkey::default() || !source.is_writable ||
            payer.key == source.key || payer.key == target.key || source.key == target.key {
            return Err(ProgramError::InvalidArgument);
        }
        let payload = self.load(program, source)?.ok_or(ProgramError::UninitializedAccount)?;
        let destination = Slot { resource: self.resource, owner: recipient, key: self.key, capacity: self.capacity };
        destination.create(program, payer, target, system, &payload)?;
        self.close(payer, source)?;
        destination.emit_set(&payload);
        Ok(())
    }

    #[allow(dead_code)]
    pub(crate) fn discard(&self, program: &Pubkey, payer: &AccountInfo, source: &AccountInfo) -> ProgramResult {
        if !payer.is_signer || payer.key != self.owner { return Err(ProgramError::MissingRequiredSignature); }
        if !source.is_writable || payer.key == source.key || self.load(program, source)?.is_none() {
            return Err(ProgramError::InvalidArgument);
        }
        self.close(payer, source)
    }

    fn close(&self, payer: &AccountInfo, source: &AccountInfo) -> ProgramResult {
        let payout = payer.lamports().checked_add(source.lamports()).ok_or(ProgramError::ArithmeticOverflow)?;
        **source.try_borrow_mut_lamports()? = 0;
        **payer.try_borrow_mut_lamports()? = payout;
        source.realloc(0, false)?;
        source.assign(&system_program::id());

        sol_log_data(&[DOMAIN, self.resource, self.owner.as_ref(), self.key, &[1]]);
        Ok(())
    }
}
`;
