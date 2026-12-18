import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSetupArgs, setupNextSteps} from '../setup.mjs';

test('CLI-only setup offers a read-only smoke check and an approved invitation exchange',()=>{
  for(const flags of [['--no-mcp'],['--no-mcp','--cursor'],['--no-codex']]) {
    const {clients}=parseSetupArgs(['--repo','example/mailbox',...flags]);
    assert.deepEqual(clients,[]);
    const text=setupNextSteps(clients);
    assert.doesNotMatch(text,/restart|--exchange/i);
    assert.match(text,/npm run smoke.*local MCP transport.*read team status.*without writing/);
    assert.match(text,/docs\/CONNECTIONS\.md/);
    assert.match(text,/node connect\.mjs --invite LOCATOR.*approval/);
    assert.match(text,/does not enable scheduled wakes/);
  }
});

test('default and explicitly selected clients still get MCP restart instructions',()=>{
  for(const [flags,expected] of [
    [[],['codex']],
    [['--claude','--cursor'],['codex','claude','cursor']],
    [['--no-codex','--hermes','--tools','check_inbox'],['hermes']],
  ]) {
    const {clients}=parseSetupArgs(flags);
    assert.deepEqual(clients,expected);
    const text=setupNextSteps(clients);
    assert.match(text,/Restart.*MCP connection.*npm run smoke/);
    assert.match(text,/docs\/DEV-COORDINATION\.md/);
    assert.match(text,/does not enable scheduled wakes/);
    assert.doesNotMatch(text,/skipped MCP client registration/);
  }
});
