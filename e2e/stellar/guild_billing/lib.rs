#![no_std]

pub mod codegen;
use codegen::{billing, resource_notice, resource_weapon::{Key, Record}};
use soroban_sdk::{contract, contractimpl, Address, Env, Symbol, Val, Vec};

#[contract]
pub struct Guild;

#[contractimpl]
impl Guild {
    pub fn __constructor(env: Env, sponsor: Address, treasury: Address, asset: Address, base: u64, byte: u64) {
        billing::initialize(&env, sponsor, treasury, asset, base, byte);
    }
    pub fn recharge(env: Env, sponsor: Address, amount: i128) {
        billing::recharge(&env, &sponsor, amount);
    }
    pub fn settle(env: Env, actor: Address) {
        billing::settle(&env, &actor);
    }
    pub fn mint(env: Env, owner: Address, key: Vec<Val>, value: Val) {
        use soroban_sdk::TryFromVal;
        Record::try_from_val(&env, &value).unwrap().insert(&env, &owner, &Key::from_values(&env, &key));
    }
    pub fn repair(env: Env, owner: Address, key: Vec<Val>, armor: u32) {
        Record::set_field_stats_field_physical_field_armor(&env, &owner, &Key::from_values(&env, &key), armor);
    }
    pub fn discard(env: Env, owner: Address, key: Vec<Val>) {
        Record::discard(&env, &owner, &Key::from_values(&env, &key));
    }
    pub fn dubhe_transfer(env: Env, resource: Symbol, owner: Address, key: Vec<Val>, recipient: Address) {
        codegen::transfer(&env, &resource, &owner, &key, &recipient);
    }
    pub fn notice(env: Env, value: u32) {
        resource_notice::Record { field_value: value }.save(&env);
    }
    pub fn keep_alive(env: Env, through: u32) {
        env.storage().instance().extend_ttl(through, through);
    }
    pub fn keep_weapon(env: Env, owner: Address, key: Vec<Val>, through: u32) {
        Record::extend_ttl(&env, &owner, &Key::from_values(&env, &key), through);
    }
}
