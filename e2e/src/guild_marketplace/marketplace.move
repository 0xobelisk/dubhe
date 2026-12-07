module guild_inventory::marketplace {
    use dubhe::dapp_service::{Self, DappHub, DappStorage, Listing, UserStorage};
    use dubhe::dapp_system;
    use guild_inventory::{dapp_key, market_listing, market_settlement, weapon};
    use sui::bcs::to_bytes;
    use sui::coin::{Self, Coin};
    use sui::sui::SUI;

    const OPEN: u8 = 0;
    const SOLD: u8 = 1;
    const CANCELLED: u8 = 2;
    const EXPIRED: u8 = 3;

    public entry fun list(
        market: &mut DappStorage, seller: &mut UserStorage, season: u32, item: u64,
        price: u64, expires_at: u64, ctx: &mut TxContext,
    ) {
        assert!(price > 0, 0);
        weapon::ensure_has(seller, season, item);
        let expiry = if (expires_at == 0) option::none() else option::some(expires_at);
        let id = dapp_system::take_record_with_id<dapp_key::DappKey, SUI>(
            dapp_key::new(), seller, b"weapon",
            vector[b"weapon", to_bytes(&season), to_bytes(&item)],
            vector[b"durability", b"rarity", b"name", b"affixes", b"stats"], price, expiry, ctx,
        );
        market_listing::set(market, id, ctx.sender(), season, item, price, expires_at, OPEN);
    }

    public entry fun buy(
        hub: &DappHub, market: &mut DappStorage, order: Listing<SUI>,
        buyer: &mut UserStorage, payment: Coin<SUI>, ctx: &mut TxContext,
    ) {
        let id = sui::object::uid_to_address(dapp_service::listing_id(&order));
        assert!(market_listing::get_status(market, id) == OPEN, 1);
        let price = dapp_service::listing_price(&order);
        let seller = dapp_service::listing_seller(&order);
        let rate = dapp_system::marketplace_fee_bps(hub);
        let fee = ((price as u256) * (rate as u256) / 10_000u256) as u64;
        let before = dapp_service::dapp_revenue_balance<SUI>(market);
        let change = dapp_system::buy_record(
            dapp_key::new(), hub, market, order, buyer, payment, ctx,
        );
        let dapp_fee = dapp_service::dapp_revenue_balance<SUI>(market) - before;
        market_settlement::set(
            market, id, ctx.sender(), seller, price, price - fee, fee - dapp_fee,
            dapp_fee, coin::value(&change),
        );
        market_listing::set_status(market, id, SOLD);
        if (coin::value(&change) == 0) coin::destroy_zero(change)
        else sui::transfer::public_transfer(change, ctx.sender());
    }

    fun can_return(market: &DappStorage, seller: &UserStorage, order: &Listing<SUI>): address {
        let id = sui::object::uid_to_address(dapp_service::listing_id(order));
        let (_, season, item, _, _, status) = market_listing::get(market, id);
        assert!(status == OPEN && !weapon::has(seller, season, item), 1);
        id
    }

    public entry fun cancel(market: &mut DappStorage, order: Listing<SUI>, seller: &mut UserStorage, ctx: &TxContext) {
        let id = can_return(market, seller, &order);
        dapp_system::restore_record(dapp_key::new(), order, seller, ctx);
        market_listing::set_status(market, id, CANCELLED);
    }

    public entry fun expire(market: &mut DappStorage, order: Listing<SUI>, seller: &mut UserStorage, ctx: &TxContext) {
        let id = can_return(market, seller, &order);
        dapp_system::expire_listing(dapp_key::new(), order, seller, ctx);
        market_listing::set_status(market, id, EXPIRED);
    }

    public fun payment_accounts(hub: &DappHub, market: &DappStorage): (address, u64) {
        (dapp_service::treasury(dapp_service::get_fee_config(hub)), dapp_service::dapp_revenue_balance<SUI>(market))
    }
}
