use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint,
    entrypoint::ProgramResult,
    program_error::ProgramError,
    pubkey::Pubkey,
};

pub mod codegen;
use codegen::resource_value::Record;

entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data != [0] {
        return Err(ProgramError::InvalidInstructionData);
    }
    let accounts = &mut accounts.iter();
    let payer = next_account_info(accounts)?;
    let record = next_account_info(accounts)?;
    let system = next_account_info(accounts)?;
    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    let current = Record::load(program_id, record, payer.key)?.map_or(0, |r| r.field_value);
    let value = current
        .checked_add(1)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    Record { field_value: value }.save(program_id, payer, record, system)
}
