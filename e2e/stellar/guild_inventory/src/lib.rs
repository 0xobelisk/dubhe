#![no_std]

pub mod codegen;

use codegen::resource_weapon::{Key, Record};
use soroban_sdk::{contract, contractimpl, Address, Env, Symbol, TryFromVal, Val, Vec};

#[contract]
pub struct Guild;

#[contractimpl]
impl Guild {
    pub fn mint(env: Env, owner: Address, key: Vec<Val>, value: Val) {
        let key = Key::from_values(&env, &key);
        let record = Record::try_from_val(&env, &value).expect("Invalid weapon record");
        record.insert(&env, &owner, &key);
    }

    pub fn repair(env: Env, owner: Address, key: Vec<Val>, armor: u32) {
        let key = Key::from_values(&env, &key);
        let mut record = Record::load(&env, &owner, &key).expect("Missing weapon record");
        record.field_stats.field_physical.field_armor = armor;
        record.replace(&env, &owner, &key);
    }

    pub fn dubhe_transfer(
        env: Env,
        resource: Symbol,
        owner: Address,
        key: Vec<Val>,
        recipient: Address,
    ) {
        codegen::transfer(&env, &resource, &owner, &key, &recipient);
    }

    pub fn keep_alive(env: Env, through: u32) {
        env.storage().instance().extend_ttl(through, through);
    }

    pub fn keep_record(env: Env, owner: Address, key: Vec<Val>, through: u32) {
        Record::extend_ttl(&env, &owner, &Key::from_values(&env, &key), through);
    }
}
