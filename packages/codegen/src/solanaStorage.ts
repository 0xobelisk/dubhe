export const storageProgram = `use solana_program::{
    account_info::AccountInfo, entrypoint::ProgramResult, program::{invoke, invoke_signed},
    program_error::ProgramError, pubkey::Pubkey, rent::Rent, system_instruction, system_program,
    sysvar::Sysvar,
};

pub(crate) fn assert_record(
    program_id: &Pubkey, account: &AccountInfo, resource: &[u8], owner: &[u8],
) -> Result<u8, ProgramError> {
    let (expected, bump) = Pubkey::find_program_address(&[b"dubhe", resource, owner], program_id);
    if account.key != &expected {
        return Err(ProgramError::InvalidSeeds);
    }
    Ok(bump)
}

pub(crate) fn write<'a>(
    program_id: &Pubkey, payer: &AccountInfo<'a>, account: &AccountInfo<'a>,
    system: &AccountInfo<'a>, resource: &[u8], owner: &[u8], data: &[u8],
) -> ProgramResult {
    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if system.key != &system_program::id() || !account.is_writable {
        return Err(ProgramError::InvalidAccountData);
    }
    let bump = assert_record(program_id, account, resource, owner)?;
    if account.owner == &system_program::id() && account.data_is_empty() {
        let bump_seed = [bump];
        let seeds: &[&[u8]] = &[b"dubhe", resource, owner, &bump_seed];
        let rent = Rent::get()?.minimum_balance(data.len()).max(1);
        let missing = rent.saturating_sub(account.lamports());
        if missing != 0 {
            invoke(
                &system_instruction::transfer(payer.key, account.key, missing),
                &[payer.clone(), account.clone(), system.clone()],
            )?;
        }
        invoke_signed(
            &system_instruction::allocate(account.key, data.len() as u64),
            &[account.clone(), system.clone()],
            &[seeds],
        )?;
        invoke_signed(
            &system_instruction::assign(account.key, program_id),
            &[account.clone(), system.clone()],
            &[seeds],
        )?;
    }
    if account.owner != program_id || account.data_len() != data.len() {
        return Err(ProgramError::InvalidAccountData);
    }
    account.try_borrow_mut_data()?.copy_from_slice(data);
    solana_program::log::sol_log_data(&[b"dubhe:v1", resource, owner, data]);
    Ok(())
}
`;
