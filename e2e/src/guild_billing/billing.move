module guild_inventory::billing {
    use dubhe::dapp_service::{Self, DappHub, DappStorage, UserStorage};
    use dubhe::dapp_system;
    use guild_inventory::dapp_key::{Self, DappKey};
    use guild_inventory::weapon;
    use guild_inventory::physical_stats;
    use guild_inventory::weapon_stats;
    use std::ascii;
    use sui::bcs::to_bytes;
    use sui::coin::Coin;
    use sui::sui::SUI;

    public entry fun mint(hub: &DappHub, app: &mut DappStorage, owner: &mut UserStorage,
        season: u32, item: u64, ctx: &mut TxContext) {
        assert!(!weapon::has(owner, season, item), 1);
        let stats = weapon_stats::new(physical_stats::new(12, 15), 9007199254740997);
        weapon::mint(owner, season, item, 25, 4, ascii::string(b"Dawn"), vector[7, 23], stats, ctx);
        settle(hub, app, owner, ctx);
    }

    public entry fun repair(hub: &DappHub, app: &mut DappStorage, owner: &mut UserStorage,
        season: u32, item: u64, durability: u32, ctx: &mut TxContext) {
        weapon::ensure_has(owner, season, item);
        weapon::set_durability(owner, season, item, durability, ctx);
        settle(hub, app, owner, ctx);
    }

    public entry fun transfer(hub: &DappHub, app: &mut DappStorage, owner: &mut UserStorage,
        target: &mut UserStorage, season: u32, item: u64, ctx: &TxContext) {
        dapp_system::transfer_user_record(dapp_key::new(), owner, target,
            vector[b"weapon", to_bytes(&season), to_bytes(&item)],
            vector[b"durability", b"rarity", b"name", b"affixes", b"stats"], ctx);
        settle(hub, app, owner, ctx);
    }

    fun settle(hub: &DappHub, app: &mut DappStorage, owner: &mut UserStorage, ctx: &TxContext) {
        dapp_system::settle_writes<DappKey>(hub, app, owner, ctx);
        assert!(dapp_service::unsettled_count(owner) == 0, 2);
    }

    public entry fun recharge(hub: &DappHub, app: &mut DappStorage, payment: Coin<SUI>, ctx: &mut TxContext) {
        dapp_system::recharge_credit<DappKey, SUI>(hub, app, payment, ctx);
    }

    public fun balance(app: &DappStorage): (u256, u256) {
        (dapp_service::credit_pool(app), dapp_service::total_settled(app))
    }
}
