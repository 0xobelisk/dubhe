import type { DubheConfig } from './types';
import { billableLeaves } from './billing';

const scalarBytes = new Map([
  ['u8', '1'],
  ['bool', '1'],
  ['u32', '4'],
  ['u64', '8'],
  ['u128', '16'],
  ['u256', '32'],
  ['address', '32']
]);

type Structs = NonNullable<DubheConfig['structs']>;

export function bytesFor(type: string, value: string, structs: Structs): string {
  return billableLeaves(type, [], structs)
    .map(({ type, path }) => {
      const field = [value, ...path].join('.');
      if (type === 'String') return `_dubheLength(bytes(${field}).length) + bytes(${field}).length`;
      if (type === 'vector<u32>') return `_dubheLength(${field}.length) + 4 * ${field}.length`;
      const size = scalarBytes.get(type);
      if (!size) throw new Error(`EVM billing: unsupported field type "${type}"`);
      return size;
    })
    .join(' + ');
}

export const evmBilling = `    struct DubheBillingRecord {
        bool present;
        uint64 field_sequence;
        uint8 field_kind;
        address field_actor;
        uint256 field_amount;
        uint256 field_bytes;
        uint256 field_credit;
        uint256 field_pending;
        uint256 field_settled;
    }

    address public immutable dubheTreasury;
    address public immutable dubheSponsor;
    uint256 public immutable dubheBaseFee;
    uint256 public immutable dubheByteFee;
    DubheBillingRecord private dubheBilling;

    event DubheSet_dubhe_billing(uint64 sequence, uint8 kind, address actor,
        uint256 amount, uint256 payloadBytes, uint256 credit, uint256 pending, uint256 settled);

    constructor(address treasury, uint256 baseFee, uint256 byteFee) {
        require(treasury != address(0) && baseFee + byteFee > 0, "Invalid Dubhe billing");
        dubheTreasury = treasury;
        dubheSponsor = msg.sender;
        dubheBaseFee = baseFee;
        dubheByteFee = byteFee;
    }

    function get_dubhe_billing() public view returns (DubheBillingRecord memory) {
        return dubheBilling;
    }

    function dubheRecharge() external payable {
        require(msg.sender == dubheSponsor && msg.value > 0, "Invalid sponsor deposit");
        dubheBilling.field_credit += msg.value;
        _dubheBillingEvent(1, msg.value, 0);
    }

    function dubheSettle() external {
        uint256 amount = dubheBilling.field_pending;
        require(amount > 0, "No accrued Dubhe fees");
        dubheBilling.field_pending = 0;
        dubheBilling.field_settled += amount;
        _dubheBillingEvent(3, amount, 0);
        _dubheSend(dubheTreasury, amount);
    }

    function dubheRefund(uint256 amount) external {
        require(msg.sender == dubheSponsor && amount > 0 && amount <= dubheBilling.field_credit,
            "Invalid sponsor refund");
        dubheBilling.field_credit -= amount;
        _dubheBillingEvent(4, amount, 0);
        _dubheSend(dubheSponsor, amount);
    }

    function _dubheCharge(uint256 payloadBytes) private {
        uint256 fee = dubheBaseFee + dubheByteFee * payloadBytes;
        require(dubheBilling.field_credit >= fee, "Insufficient Dubhe credit");
        dubheBilling.field_credit -= fee;
        dubheBilling.field_pending += fee;
        _dubheBillingEvent(2, fee, payloadBytes);
    }

    function _dubheBillingEvent(uint8 kind, uint256 amount, uint256 payloadBytes) private {
        DubheBillingRecord storage entry = dubheBilling;
        entry.present = true;
        entry.field_kind = kind;
        entry.field_actor = msg.sender;
        entry.field_amount = amount;
        entry.field_bytes = payloadBytes;
        emit DubheSet_dubhe_billing(++entry.field_sequence, kind, msg.sender, amount,
            payloadBytes, entry.field_credit, entry.field_pending, entry.field_settled);
    }

    function _dubheSend(address recipient, uint256 amount) private {
        (bool sent,) = recipient.call{value: amount}("");
        require(sent, "Dubhe payment failed");
    }

    function _dubheLength(uint256 count) private pure returns (uint256 size) {
        size = 1;
        while (count >= 128) {
            count >>= 7;
            ++size;
        }
    }`;
