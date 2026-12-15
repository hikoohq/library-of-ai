import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR_REGISTRY, VortexError, errorRef, fromJsonRpcError, toJsonRpcError } from '@hikoo-core/ai-law-contracts';
import { PLUGIN_ERROR_REGISTRY } from './index.js';

test('plugin errors register unique references and resolve through JSON-RPC', () => {
  assert.ok(PLUGIN_ERROR_REGISTRY.length > 0);
  const codes = new Set(ERROR_REGISTRY.map(({ code }) => code));
  const sequences = new Set(ERROR_REGISTRY.map(({ ref }) => ref.slice(0, -1)));

  for (const { code, ref, categories } of PLUGIN_ERROR_REGISTRY) {
    assert.ok(code === 'HISTORIAN_COMING_SOON' ? ref === 'AW-1243' : /^LB-\d{4}$/.test(ref), 'Invalid reference for ' + code);
    assert.ok(!codes.has(code), 'Duplicate error code: ' + code);
    const sequence = ref.slice(0, -1);
    assert.ok(!sequences.has(sequence), 'Duplicate sequence for ' + code);
    codes.add(code);
    sequences.add(sequence);

    const error = new VortexError(categories[0], 'fixture', { code });
    assert.equal(errorRef(error), ref, code);
    const rpc = toJsonRpcError(error);
    assert.equal(typeof rpc.data === 'object' ? rpc.data?.ref : undefined, ref, code);
    assert.equal(errorRef(fromJsonRpcError(rpc)), ref, code);
  }
});
