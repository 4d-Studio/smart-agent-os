import { describe, expect, it } from 'vitest';
import { loadEnv, SETTINGS_DEFAULTS } from '../src/config.js';

describe('loadEnv', () => {
  const base = { ANTHROPIC_API_KEY: 'sk-ant', TELEGRAM_BOT_TOKEN: 'tg-token' };

  it('requires an LLM key and the bot token', () => {
    expect(() => loadEnv({ TELEGRAM_BOT_TOKEN: 'x' })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => loadEnv({ ANTHROPIC_API_KEY: 'x' })).toThrow(/TELEGRAM_BOT_TOKEN/);
  });

  // regression: BUGS.md "empty-string env vars treated as present"
  it('treats empty-string env values as unset (compose passes ${VAR:-})', () => {
    expect(() =>
      loadEnv({ ANTHROPIC_API_KEY: '', OPENROUTER_API_KEY: '', TELEGRAM_BOT_TOKEN: 'x' }),
    ).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => loadEnv({ ANTHROPIC_API_KEY: 'x', TELEGRAM_BOT_TOKEN: '' })).toThrow(
      /TELEGRAM_BOT_TOKEN/,
    );
    const env = loadEnv({ ...base, HONCHO_API_KEY: '', SMART_OS_DATA: '', DATABASE_URL: '' });
    expect(env.honchoApiKey).toBeUndefined();
    expect(env.dataDir).toBe('/data');
    expect(env.databaseUrl).toBe('postgres://smartos:smartos@localhost:5432/smartos');
  });

  it('accepts OpenRouter-only setups', () => {
    const env = loadEnv({ OPENROUTER_API_KEY: 'or-key', TELEGRAM_BOT_TOKEN: 'x' });
    expect(env.openrouterApiKey).toBe('or-key');
  });

  it('defaults the data dir to /data and honors SMART_OS_DATA', () => {
    expect(loadEnv(base).dataDir).toBe('/data');
    expect(loadEnv({ ...base, SMART_OS_DATA: '/tmp/os' }).dataDir).toBe('/tmp/os');
  });
});

describe('settings defaults (SPEC §3.2)', () => {
  it('matches the spec table exactly', () => {
    expect(SETTINGS_DEFAULTS).toEqual({
      'router.max_chain_depth': 5,
      'router.max_wakes_per_agent_per_hour': 10,
      'runner.infra_retries': 2,
      'runner.max_steered_rewrites': 2,
      'runner.cost_tripwire_multiplier': 3,
      'runner.stale_run_minutes': 120,
      'eval.calibration_runs': 10,
      'session.idle_release_minutes': 30,
      'session.chat_timeout_seconds': 300,
      'storage.transcript_retention_days': 30,
      'memory.default_backend': 'file',
      'telegram.general_topic_pings': true,
      // not in the SPEC §3.2 table: internal bookkeeping (the adopted forum
      // group), null until the bot adopts a group on first message
      'telegram.group_id': null,
    });
  });
});
