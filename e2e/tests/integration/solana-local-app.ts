import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { Connection, Keypair, LAMPORTS_PER_SOL } from '@solana/web3.js';
import type { SolanaDeployment } from '@0xobelisk/client/deployment';

const run = promisify(execFile);

export const solanaLocalRpc = () => process.env.DUBHE_SOLANA_RPC ?? 'http://127.0.0.1:8899';
export async function publishSolanaApp(rootDir: string, name: string, rpc: string) {
  const project = path.join(rootDir, 'solana', name);
  const artifactDir = path.join(project, 'target', 'deploy');
  const artifact = path.join(artifactDir, name + '.so');
  const buildBinary = process.env.DUBHE_SOLANA_BUILD_BIN;
  const platformTools = process.env.DUBHE_SOLANA_PLATFORM_TOOLS;
  const buildOptions = { cwd: project, timeout: 480_000, maxBuffer: 8 * 1024 * 1024 };
  if (platformTools) {
    const rust = path.join(platformTools, 'rust', 'bin');
    const executable = (name: string) =>
      path.join(rust, name + (process.platform === 'win32' ? '.exe' : ''));
    const targetDir = path.join(project, 'target');
    await run(
      executable('cargo'),
      [
        'build',
        '--target',
        'sbf-solana-solana',
        '--release',
        '--locked',
        '--target-dir',
        targetDir
      ],
      { ...buildOptions, env: { ...process.env, RUSTC: executable('rustc') } }
    );
    await mkdir(artifactDir, { recursive: true });
    await cp(path.join(targetDir, 'sbf-solana-solana', 'release', name + '.so'), artifact);
  } else
    await run(
      buildBinary ?? 'cargo',
      [
        ...(buildBinary ? [] : ['build-sbf']),
        '--manifest-path',
        path.join(project, 'Cargo.toml'),
        '--sbf-out-dir',
        artifactDir,
        ...(process.env.DUBHE_SOLANA_TOOLS_VERSION
          ? ['--tools-version', process.env.DUBHE_SOLANA_TOOLS_VERSION]
          : []),
        '--',
        '--locked'
      ],
      buildOptions
    );

  const connection = new Connection(rpc, 'confirmed');
  const fundedKeypair = process.env.DUBHE_SOLANA_FUNDED_KEYPAIR;
  const deployer = fundedKeypair
    ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await readFile(fundedKeypair, 'utf8'))))
    : Keypair.generate();
  const program = Keypair.generate();
  const authorityFile = path.join(rootDir, 'solana-deployer.json');
  const programFile = path.join(rootDir, 'solana-program.json');
  await Promise.all([
    writeFile(authorityFile, JSON.stringify([...deployer.secretKey]), { mode: 0o600 }),
    writeFile(programFile, JSON.stringify([...program.secretKey]), { mode: 0o600 })
  ]);
  if (fundedKeypair) {
    if ((await connection.getBalance(deployer.publicKey)) < 5 * LAMPORTS_PER_SOL) {
      throw new Error('The Solana fixture payer needs at least 5 local SOL');
    }
  } else {
    const latest = await connection.getLatestBlockhash('confirmed');
    const airdrop = await connection.requestAirdrop(deployer.publicKey, 5 * LAMPORTS_PER_SOL);
    const funds = await connection.confirmTransaction(
      { ...latest, signature: airdrop },
      'confirmed'
    );
    if (funds.value.err) throw new Error('Solana local faucet did not fund the deployer');
  }

  const { stdout } = await run(
    process.env.DUBHE_SOLANA_BIN ?? 'solana',
    [
      '--url',
      rpc,
      '--keypair',
      authorityFile,
      '--output',
      'json',
      'program',
      'deploy',
      '--program-id',
      programFile,
      artifact
    ],
    { timeout: 120_000 }
  );
  const receipt = JSON.parse(stdout) as { programId: string; signature?: string };
  const address = program.publicKey.toBase58();
  if (receipt.programId !== address)
    throw new Error('Solana deployment returned the wrong program ID');
  const [publication] = await connection.getSignaturesForAddress(
    program.publicKey,
    { limit: 1 },
    'confirmed'
  );
  const signature = receipt.signature ?? publication?.signature;
  if (!signature) throw new Error('Solana deployment did not return a transaction');
  const status = await connection.getSignatureStatus(signature, { searchTransactionHistory: true });
  if (!status.value || status.value.err)
    throw new Error('Solana deployment transaction was not accepted');

  // The loader makes the program callable after the deployment slot.
  const deadline = Date.now() + 45_000;
  while ((await connection.getSlot('confirmed')) <= status.value.slot) {
    if (Date.now() >= deadline) throw new Error('Solana program did not become callable');
    await sleep(200);
  }

  const chainId = await connection.getGenesisHash();
  return {
    connection,
    deployer,
    deployment: {
      chain: 'solana',
      chainId,
      address,
      startHeight: String(status.value.slot),
      transaction: signature
    } satisfies SolanaDeployment
  };
}
