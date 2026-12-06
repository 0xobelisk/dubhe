import type { CommandModule } from 'yargs';
import {
  codegen,
  codegenAptos,
  codegenCosmWasm,
  codegenEvm,
  codegenNear,
  codegenSolana,
  codegenStellar,
  codegenStarknet,
  codegenTon,
  generateFromConfig
} from '@0xobelisk/sui-common';
import chalk from 'chalk';
import { handlerExit } from './shell';
import { getDefaultNetwork } from '../utils';

type Options = {
  'config-path'?: string;
  target?:
    | 'sui'
    | 'evm'
    | 'solana'
    | 'near'
    | 'aptos'
    | 'stellar'
    | 'cosmwasm'
    | 'starknet'
    | 'ton';
  network?: 'mainnet' | 'testnet' | 'devnet' | 'localnet' | 'default';
  mode?: 'user_pays' | 'dapp_subsidizes';
};

const commandModule: CommandModule<Options, Options> = {
  command: 'generate',
  // 'schemagen' kept as a deprecated alias for backward compatibility
  aliases: ['schemagen'],

  describe: 'Generate contract code from dubhe.config.ts',

  builder: {
    target: {
      type: 'string',
      choices: [
        'sui',
        'evm',
        'solana',
        'near',
        'aptos',
        'stellar',
        'cosmwasm',
        'starknet',
        'ton'
      ] as const,
      default: 'sui',
      desc: 'Chain target'
    },
    'config-path': {
      type: 'string',
      default: 'dubhe.config.ts',
      desc: 'Path to the config file'
    },
    network: {
      type: 'string',
      choices: ['mainnet', 'testnet', 'devnet', 'localnet', 'default'] as const,
      default: 'default',
      desc: 'Node network (mainnet/testnet/devnet/localnet)'
    },
    mode: {
      type: 'string',
      choices: ['user_pays', 'dapp_subsidizes'] as const,
      default: 'user_pays',
      desc: 'Initial settlement mode for this DApp (only applies on first generate)'
    }
  },

  async handler({ 'config-path': configPath, target, network, mode }) {
    try {
      if (!configPath) throw new Error('Config path is required');
      if (target && target !== 'sui') {
        const generator = {
          evm: codegenEvm,
          solana: codegenSolana,
          near: codegenNear,
          aptos: codegenAptos,
          stellar: codegenStellar,
          cosmwasm: codegenCosmWasm,
          starknet: codegenStarknet,
          ton: codegenTon
        }[target];
        await generateFromConfig(configPath, generator);
        console.log(chalk.green(`${target.toUpperCase()} contract code generated.`));
        handlerExit();
        return;
      }
      const suiNetwork = network === 'default' ? await getDefaultNetwork() : network;
      if (network === 'default') {
        console.log(chalk.yellow(`Use default network: ${suiNetwork}`));
      }
      const initialMode: 0 | 1 = mode === 'dapp_subsidizes' ? 0 : 1;
      await generateFromConfig(configPath, (rootDir, config) =>
        codegen(rootDir, config, suiNetwork, initialMode)
      );
      handlerExit();
    } catch (error: any) {
      console.log(chalk.red('Generate failed!'));
      console.error(error.message);
      handlerExit(1);
    }
  }
};

export default commandModule;
