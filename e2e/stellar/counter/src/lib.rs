#![no_std]

pub mod codegen;

use codegen::resource_value::Record;
use soroban_sdk::{contract, contractimpl, Address, Env};

#[contract]
pub struct Counter;

#[contractimpl]
impl Counter {
    pub fn inc(env: Env, owner: Address) {
        owner.require_auth();
        let current = Record::load(&env, &owner).map_or(0, |record| record.field_value);
        Record {
            field_value: current.checked_add(1).expect("Counter overflow"),
        }
        .save(&env, &owner);
    }

    pub fn keep_alive(env: Env, through: u32) {
        env.storage().instance().extend_ttl(through, through);
    }
}
