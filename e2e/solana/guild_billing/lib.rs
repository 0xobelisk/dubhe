use solana_program::{
    account_info::{next_account_info, AccountInfo}, entrypoint, entrypoint::ProgramResult,
    program_error::ProgramError, pubkey::Pubkey,
};

pub mod codegen;
use codegen::billing::Billing;
use codegen::resource_notice;
use codegen::resource_weapon::{Key, Record, KEY_BYTES};

entrypoint!(process_instruction);

fn process_instruction(program: &Pubkey, entries: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (&opcode, args) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    if opcode >= 240 {
        return Billing::dispatch(program, entries, data);
    }
    let accounts = &mut entries.iter();
    let payer = next_account_info(accounts)?;
    let source = next_account_info(accounts)?;
    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if opcode == 4 {
        let system = next_account_info(accounts)?;
        let value = u32::from_le_bytes(args.try_into().map_err(|_| ProgramError::InvalidInstructionData)?);
        return resource_notice::Record { field_value: value }.save(program, payer, source, system);
    }
    if args.len() < KEY_BYTES {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (key, args) = args.split_at(KEY_BYTES);
    let key = Key::decode(key)?;
    let destination = if opcode == 1 { Some(next_account_info(accounts)?) } else { None };
    let system = next_account_info(accounts)?;
    let billing = Billing { config: next_account_info(accounts)?, vault: next_account_info(accounts)? };
    match opcode {
        0 => Record::decode(args)?.insert(program, payer, source, system, &key, &billing),
        1 => {
            let recipient = Pubkey::new_from_array(args.try_into().map_err(|_| ProgramError::InvalidInstructionData)?);
            Record::transfer(program, payer, source, destination.unwrap(), system, &key, &recipient, &billing)
        }
        2 => {
            let armor = u32::from_le_bytes(args.try_into().map_err(|_| ProgramError::InvalidInstructionData)?);
            Record::set_field_stats_field_physical_field_armor(program, payer, source, &key, &billing, armor)
        }
        3 if args.is_empty() => Record::discard(program, payer, source, &key),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}
