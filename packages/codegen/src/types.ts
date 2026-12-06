import type { FieldLimits } from '@0xobelisk/schema';

export type ComponentType = 'Onchain' | 'Offchain';

export type SchemaType =
  | 'address'
  | 'bool'
  | 'u8'
  | 'u32'
  | 'u64'
  | 'u128'
  | 'u256'
  | 'String'
  | 'vector<address>'
  | 'vector<bool>'
  | 'vector<u8>'
  | 'vector<vector<u8>>'
  | 'vector<u32>'
  | 'vector<u64>'
  | 'vector<u128>'
  | 'vector<u256>'
  | string;

export type MoveType = SchemaType;

export type Component = {
  offchain?: boolean;
  global?: boolean;
  fields: Record<string, SchemaType>;
  keys?: string[];
  limits?: FieldLimits;
  // Storage extension annotations
  reactive?: boolean; // generate _reactive cross-user write variants
  fungible?: boolean; // generate add/sub instead of set
  transferable?: boolean; // generate cross-layer transfer functions
  listable?: boolean; // generate list/buy/cancel_listing/expire_listing
};

/** Config for a DApp-owned named shared object (e.g. guild, boss). */
export type ObjectConfig = {
  fields: Record<string, SchemaType>;
  /** Resources (from the `resources` section) this object accepts for transfers. */
  accepts?: string[];
  /** Other objects/scenes whose data can be transferred into this object. */
  acceptsFrom?: string[];
  /** If true, only the DApp admin can call create_<key>. */
  adminOnly?: boolean;
};

/** Config for a standalone ScenePermit (participant management only). */
export type PermitConfig = {
  // Reserved for future permit-level options.
};

export type SceneAuthorization = { kind: 'permit'; permit: string } | { kind: 'system' };

/** Config for a SceneStorage object (pure data storage, symmetric to ObjectConfig). */
export type SceneConfig = {
  fields: Record<string, SchemaType>;
  /** Resources this scene accepts for transfers. */
  accepts?: string[];
  /** Other objects/scenes whose data can be transferred into this scene. */
  acceptsFrom?: string[];
  /** Explicit write authorization model for this SceneStorage. */
  authorization: SceneAuthorization;
};

export type ErrorDefinition = {
  message: string;
};

export type ErrorEntry = string | ErrorDefinition;

export type DubheConfig = {
  name: string;
  description: string;
  billing?: { mode: 'developer_pays' };
  structs?: Record<string, Record<string, SchemaType>>;
  enums?: Record<string, string[]>;
  resources?: Record<string, Component | SchemaType>;
  objects?: Record<string, ObjectConfig>;
  permits?: Record<string, PermitConfig>;
  scenes?: Record<string, SceneConfig>;
  errors?: Record<string, ErrorEntry>;
};

export type DubheMetadata = {
  resources: Record<string, Component | SchemaType>;
  enums: Record<string, string[]>;
};

export type BaseType = any;
export type ErrorData = Record<string, ErrorEntry>;
export type EventData = any;
