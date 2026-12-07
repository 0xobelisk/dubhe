// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "./GuildInventory.sol";

contract GuildMarketplace is GuildInventory {
    uint8 private constant OPEN = 0;
    uint8 private constant SOLD = 1;
    uint8 private constant CANCELLED = 2;
    uint8 private constant EXPIRED = 3;

    address public immutable treasury;
    uint64 public dappRevenue;
    uint160 private nextListing;
    mapping(address => Resource_weapon) private escrow;

    constructor() {
        treasury = msg.sender;
    }

    function list(uint32 season, uint64 item, uint64 price, uint64 expiresAt) external {
        require(price > 0 && (expiresAt == 0 || expiresAt > block.timestamp * 1000), "Invalid terms");
        Resource_weapon memory weapon = get_weapon(msg.sender, season, item);
        require(weapon.present, "Missing weapon");
        address id = address(++nextListing);
        escrow[id] = weapon;
        _delete_weapon(season, item);
        _set_market_listing(id, msg.sender, season, item, price, expiresAt, OPEN);
    }

    function buy(address id) external payable {
        Resource_market_listing memory order = active(id);
        require(msg.sender != order.field_seller, "Self purchase");
        require(order.field_expires_at == 0 || block.timestamp * 1000 < order.field_expires_at, "Expired");
        require(msg.value >= order.field_price && msg.value <= type(uint64).max, "Invalid payment");
        require(!get_weapon(msg.sender, order.field_season, order.field_item).present, "Already owned");

        uint64 fee = uint64(uint256(order.field_price) * 300 / 10_000);
        uint64 dappFee = fee / 2;
        uint64 frameworkFee = fee - dappFee;
        uint64 sellerAmount = order.field_price - fee;
        uint64 change = uint64(msg.value) - order.field_price;

        release(id, order, msg.sender, SOLD);
        dappRevenue += dappFee;
        _set_market_settlement(id, msg.sender, order.field_seller, order.field_price, sellerAmount, frameworkFee, dappFee, change);

        // Effects consume the listing before any payment recipient can call back.
        pay(order.field_seller, sellerAmount);
        pay(treasury, frameworkFee);
        pay(msg.sender, change);
    }

    function cancel(address id) external {
        Resource_market_listing memory order = active(id);
        require(msg.sender == order.field_seller, "Not seller");
        release(id, order, order.field_seller, CANCELLED);
    }

    function expire(address id) external {
        Resource_market_listing memory order = active(id);
        require(order.field_expires_at != 0 && block.timestamp * 1000 >= order.field_expires_at, "Not expired");
        release(id, order, order.field_seller, EXPIRED);
    }

    function active(address id) private view returns (Resource_market_listing memory order) {
        order = get_market_listing(id);
        require(order.present && order.field_status == OPEN && escrow[id].present, "Listing closed");
    }

    function release(address id, Resource_market_listing memory order, address recipient, uint8 state) private {
        require(!get_weapon(recipient, order.field_season, order.field_item).present, "Already owned");
        Resource_weapon memory weapon = escrow[id];
        delete escrow[id];
        _set_market_listing(id, order.field_seller, order.field_season, order.field_item, order.field_price, order.field_expires_at, state);
        _put_weapon(recipient, order.field_season, order.field_item, weapon);
    }

    function pay(address recipient, uint64 amount) private {
        if (amount == 0) return;
        (bool sent,) = recipient.call{value: amount}("");
        require(sent, "Payment failed");
    }
}
