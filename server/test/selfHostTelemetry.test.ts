import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatSelfHostStatsSection,
  validateSelfHostPing,
} from '../src/selfHostTelemetry.ts';

describe('selfHostTelemetry', () => {
  it('validates a well-formed anonymous ping payload', () => {
    const res = validateSelfHostPing({
      instanceId: 'A1B2C3D4-E5F6-4789-8ABC-DEF012345678',
      version: '2.7.2',
      arch: 'linux/arm64',
    });
    assert.deepEqual(res, {
      instanceId: 'a1b2c3d4-e5f6-4789-8abc-def012345678',
      version: '2.7.2',
      arch: 'linux/arm64',
    });
  });

  it('rejects non-UUID instanceId or unsafe version/arch strings', () => {
    assert.equal(validateSelfHostPing({ instanceId: 'not-a-uuid', version: '2.7.2', arch: 'linux/amd64' }), null);
    assert.equal(
      validateSelfHostPing({
        instanceId: 'a1b2c3d4-e5f6-4789-8abc-def012345678',
        version: '2.7.2; DROP TABLE',
        arch: 'linux/amd64',
      }),
      null,
    );
    assert.equal(validateSelfHostPing(null), null);
  });

  it('formats the operator CLI summary section', () => {
    const text = formatSelfHostStatsSection({
      total: 12,
      active7d: 8,
      active30d: 10,
      byVersion: [{ key: '2.7.2', count: 7 }, { key: '2.7.1', count: 3 }],
      byArch: [{ key: 'linux/amd64', count: 6 }, { key: 'linux/arm64', count: 4 }],
    });
    assert.match(text, /Total seen: 12/);
    assert.match(text, /Active 7d: 8/);
    assert.match(text, /2\.7\.2=7/);
    assert.match(text, /linux\/arm64=4/);
  });
});
