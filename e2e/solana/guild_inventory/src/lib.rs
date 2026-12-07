use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint,
    entrypoint::ProgramResult,
    program_error::ProgramError,
    pubkey::Pubkey,
};

pub mod codegen;
use codegen::resource_weapon::{Key, Record, KEY_BYTES};

entrypoint!(process_instruction);

fn process_instruction(program: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (&opcode, args) = data
        .split_first()
        .ok_or(ProgramError::InvalidInstructionData)?;
    if args.len() < KEY_BYTES {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (key, args) = args.split_at(KEY_BYTES);
    let key = Key::decode(key)?;
    let accounts = &mut accounts.iter();
    let owner = next_account_info(accounts)?;
    let source = next_account_info(accounts)?;
    if !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    match opcode {
        0 => {
            Record::decode(args)?.insert(program, owner, source, next_account_info(accounts)?, &key)
        }
        1 => {
            let recipient = Pubkey::new_from_array(
                args.try_into()
                    .map_err(|_| ProgramError::InvalidInstructionData)?,
            );
            let destination = next_account_info(accounts)?;
            let system = next_account_info(accounts)?;
            Record::transfer(
                program,
                owner,
                source,
                destination,
                system,
                &key,
                &recipient,
            )
        }
        2 => {
            let mut record = Record::load(program, source, owner.key, &key)?
                .ok_or(ProgramError::UninitializedAccount)?;
            record.field_stats.field_physical.field_armor = u32::from_le_bytes(
                args.try_into()
                    .map_err(|_| ProgramError::InvalidInstructionData)?,
            );
            record.replace(program, owner, source, &key)
        }
        _ => Err(ProgramError::InvalidInstructionData),
    }
}
