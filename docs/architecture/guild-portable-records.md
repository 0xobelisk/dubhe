# Guild 装备跨链存储与索引设计

状态为设计验证。适配顺序是 Aptos、Solana、NEAR、Stellar。Sui、EVM 和本地 Polkadot Hub 已有完整 Guild 回归，作为其余后端的行为基准。

## 一份配置定义什么

复用 [Guild 装备配置](../../e2e/guild-inventory.config.ts)。共享模型定义数据含义和合法取值，各后端保留原生存储及事件编码。

| 项目       | Guild 便携规格                                                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 记录身份   | `weapon` 下是 `(owner, season_id: u32, item_id: u64)`。所有者使用本链规范地址，显式键顺序固定为 `[season_id, item_id]`。            |
| 值         | `durability: u32`、`rarity: u8`、名称、词条、嵌套 `stats`。键字段独立传输，值编码不重复包含键。                                     |
| 范围       | 名称沿用当前 1–64 字节 ASCII，词条最多 8 个 `u32` ID，允许空列表，保留顺序和重复项。嵌套字段和列表按配置顺序编码。                  |
| SDK 和索引 | 整数在 JSON 中使用规范十进制字符串。新键接口接受 `bigint` 或规范十进制字符串，拒绝负数、前导零和越界值。旧 SDK 的无键接口保持兼容。 |
| 唯一性     | 同一所有者、同一赛季、同一 ID 至多一条记录。不同所有者可以有相同显式键，转移到已占用的目标键必须整体失败。                          |

把现有 `codegen/src/structs.ts` 与 `client/src/indexed/types.ts` 中重复的校验收敛到一个共享的 schema 模块。它解析键顺序、字段布局、嵌套类型和每个可变长字段的约束，为代码生成、SDK、部署清单和索引提供同一个结果。先把名称和词条长度限制声明进配置，再移除各端手写的重复限制。后端按能力检查使用到的特性，并在写生成文件前返回字段路径和缺失能力。

索引沿用现有 `(chain, chainId, deployment, resource, owner, record_key)` 主键。存进 `record_key` 的是规范化标量数组的 JSON（例如 `["7","9007199254740993"]`）。地址和整数按各自字段类型规范化。未带键的旧资源继续使用空键。第一版提供按完整键读写，库存列表和二级索引可以独立添加。

## 合约和事件的共同规则

```text
共享 Guild 配置 → 规范化 schema → 各链生成器 → 原生存储
                      ↓                           ↓
                  SDK 读写 ABI            已成功提交的原生事件
                      ↓                           ↓
                    链上读              原生解码 → IndexedEvent → SQLite
```

- **创建和更新。** 合约从已认证的调用方获得所有者。创建要求键不存在，单属性更新要求键已存在，在链上读当前记录并修改 `stats.physical.armor`，保留其余值。新增适配器发送更新后的全量快照。现有 Sui `SetField` 路径保持兼容。
- **转移。** 在同一原子操作内校验发起者、源记录和目标键，先删除源记录，再写入目标记录。接收方无需共同签名或先建个人存储，目标创建费用遵循各链规则。拒绝自转、源缺失和目标冲突。成功时产生源 `delete` 和目标 `set`，后者携带完整值。失败交易无投影变化。
- **重放与最终性。** 适配器只收录已成功提交、属于该部署的原生事件，按本链顺序处理。转移两条事件必须共用一个能完整读取的提交边界。沿用原生交易或 receipt 的稳定事件位置去重，并在同一个 SQLite 事务内提交事件、记录和游标。发现已知协议事件不可解码、缺页、历史剪枝或日志不完整时，停在当前游标并报错。
- **版本。** 现有部署清单的标量指纹和旧事件格式保持兼容。新布局让指纹纳入键顺序、字段顺序、嵌套定义、长度限制和逻辑 schema 版本。每条部署另记录它采用的原生布局或事件版本。Solana 使用 `dubhe:v2` 日志，Aptos 为键控事件用独立类型。首次 Guild 验收使用新部署。已有链上记录的新增字段需要显式升级策略和回填，不由生成器自动解释成新布局。

## 后端设计

### Aptos

现有 [Aptos 生成器](../../packages/codegen/src/aptos.ts) 的 `Stored has key` 发布在每个用户账户下。让收件人领第一件装备时继续走 `move_to(recipient, Stored)` 会要求接收方的 signer。新资源改为发布者下的 `Inventory { weapons: Table<WeaponKey, Weapon> }`，表键含所有者和两个显式键。由 `init_module` 初始化一次。内部函数只从发起者 signer 构造写入源键，注册表本身的可变引用不对外暴露。两个表项在一次 Move 交易内完成移动。

生成 `#[view]` 点读和两个模块事件（如 `KeyedRecordSet`、`KeyedRecordDelete`）。事件携带类型化复合键和 Move 记录，沿用 ledger version、交易哈希及交易内事件位置。SDK 和 [Aptos 索引](../../packages/client/src/indexer/aptos.ts) 复用同一个 schema 解码器，覆盖地址、嵌套结构、向量和 Aptos REST 整数格式。保持发布地址和资源模块的过滤。

原型用真实 Aptos Move VM 验证发布者表、接收方无 signer、跨赛季键隔离、嵌套更新、目标冲突、非所有者拒绝及词条上限，并逐条检查目标快照和源删除事件。正式验收再检查 REST 中实际返回的复杂事件及重启重放。[Aptos 资源](https://aptos.dev/network/blockchain/resources)、[Aptos 模块事件](https://aptos.dev/network/blockchain/events)

### Solana

复用 [现有账户分配逻辑](../../packages/codegen/src/solanaStorage.ts)，为每个键控记录分配一个 PDA。种子依次使用 `"dubhe:v2"`、`SHA256(UTF8(resource))`、所有者公钥 32 字节、`SHA256(规范二进制键)`，由程序和 SDK 各自推导，签名用规范 bump。Guild 键是 `u32 LE || u64 LE`，固定 12 字节。不要从调用指令直接信任 PDA、bump 或目标键。地址哈希用于定位，读取时还要核对程序 owner、记录版本、存储中的原始 owner 和键。

以 180 字节账户为 Guild 的固定上限布局。55 字节头包含 8 字节判别码、1 字节版本、32 字节 owner、12 字节原始键和 2 字节 LE 有效长度。值按 Borsh 字段顺序编码，上限 125 字节（5 字节耐久/稀有度、68 字节名称、36 字节词条、16 字节嵌套属性）。变长部分使用长度前缀，账户尾部零填充，读时检查有效长度且解码必须完整消费它。数据不会因改名或增减词条而重新分配账户。

转移指令一次传齐来源及目标 PDA，源所有者签名并支付新增目标的免租差额，收件方无需签名。目标只允许初始化为空数据的 System Program PDA，允许已预注入少量余额的地址；目标已存记录则拒绝。写入目标后关闭源账户，退还余额给源所有者。创建、关闭和两条日志都在同一指令内完成。SDK 报价使用当前节点的免租 RPC。正式验收需要真实验证器执行账户创建、关闭、回滚和权限拒绝。

原型使用 Solana SDK 推导 PDA，验证不同所有者、赛季、装备 ID 和旧版 PDA 的地址隔离。用最大规格数据签名并序列化两种 legacy 交易，创建为 375 字节，转移为 314 字节。本地 Agave 2.1.21 节点对 180 字节账户报告 2,143,680 lamports 的免租余额。这里测的是账户与交易尺寸，执行成本在正式合约回归时测量。

[Solana 索引](../../packages/client/src/indexer/solana.ts) 继续按 finalized slot 及交易日志位置推进。支持 v2 日志前须检查交易状态和实际发出日志的程序帧，丢弃失败 CPI 的日志。对于已知包含 Dubhe 程序调用的交易，用 message 及可用的 inner-instruction 元数据判断日志是否缺失；生产回放要求历史 RPC 保留完整的交易和调用元数据，无法完整判定时不继续推进游标。[Solana PDA 种子约束](https://solana.com/developers/docs/core/pda/pda-derivation)、[Solana 账户限制](https://solana.com/developers/docs/core/accounts)

### NEAR 和 Stellar

| 后端    | 存储、权限和转移                                                                                                                                                                         | 该链专属验收                                                                                                                      |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| NEAR    | 合约内的持久 map 使用 `AccountId + Key`。权限取 `predecessor_account_id()`，同一成功 receipt 内同步删源、写目标并发 NEP-297 事件。明确创建和转移临时存储费用由发起者承担，预检失败回滚。 | 沿用交易、receipt、日志位置去重。加入多个 receipt、跨分页及索引重启的回归。转移范围是单合约库存。                                 |
| Stellar | 用 Soroban persistent `DataKey::Weapon(owner, season_id, item_id)` 和 `require_auth`。一次合约调用完成转移。SDK 模拟时覆盖源和目标 footprint，处理目标已归档但仍占用的情况。             | 真实归档、恢复和再次读写。归档不会生成装备删除事件，索引不能因 RPC 未读到 live entry 而丢记录。旧 ledger 事件缺失时需要归档 RPC。 |

NEAR 跨合约调用由 receipt 执行。Soroban 应按节点协议处理自动恢复或预先恢复。[NEAR receipt 规范](https://github.com/near/nearcore/blob/master/docs/RuntimeSpec/Receipts.md)、[Soroban 自动恢复](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0066.md)

## 实现顺序和合并门槛

1. 先接共享 schema 和版本。固定 Guild 黄金样本及边界输入，锁住旧 Counter 指纹和数据库行为。
2. Aptos 先完成生成、签名提交、点读、原生模块事件解码和 SQLite 重放。验收包含目标冲突和无接收方 signer 的转移。
3. Solana 用同一份配置完成上述验收，并验证错误 PDA、非签名者、预注入余额的目标 PDA、源账户关闭及失败 CPI。记录最大规格的账户数据大小和实测交易费用。
4. 前两链通过后接 NEAR、Stellar。后端通过相同的 Guild 验收才能宣称支持。额外覆盖各自的 receipt 或归档场景。

通用端到端验收在两个赛季创建相同的大 `u64` ID，保留有序、重复与空词条的样例。只改目标装备的一项嵌套属性。停索引后转移并做非法转移，再启动并验证源、目标和另一件装备。回拨游标应增加零条重复事件，从空库全量重建应得到与链上读一致的记录。继续跑无键 Counter 回归。

## 复现设计验证

- 在 [Aptos 原型](../../e2e/design-spikes/guild-records/aptos) 上运行 `aptos move test --package-dir e2e/design-spikes/guild-records/aptos`。它使用与当前生成器同版本的框架依赖。
- 构建 `@0xobelisk/codegen` 后运行 `node e2e/design-spikes/guild-records/solana-layout.mjs`。[脚本](../../e2e/design-spikes/guild-records/solana-layout.mjs) 从真实 Guild 配置计算布局，使用 Solana SDK 验证 PDA 和序列化交易尺寸。设置 `DUBHE_SOLANA_DESIGN_RPC` 为本地验证器 URL 可同时测免租余额。该脚本不发送交易。
