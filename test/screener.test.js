import test from 'node:test';import assert from 'node:assert/strict';
import {screenerPreset,screenerCsv,screenerEscape,screenerLinks} from '../public/lib/screener.js';
import {parseRoute,routeFor} from '../public/lib/routes.js';
test('screener route and presets',()=>{assert.equal(parseRoute('#/screener').view,'screener');assert.equal(routeFor('screener'),'#/screener');assert.equal(screenerPreset().min_pnl,50000);assert.equal(screenerPreset('all').min_trades,0);});
test('wallet links and display cannot inject markup',()=>{assert.throws(()=>screenerLinks('<bad>'));assert.equal(screenerEscape('<x>'),'&lt;x&gt;');assert.match(screenerLinks('0x'+'a'.repeat(40)).Hypurrscan,/^https:\/\/hypurrscan.io\//);});
test('CSV preserves ratios and quotes',()=>{const csv=screenerCsv([{address:'0xabc',ropc:99,flags:['unknown','a"b']}]);assert.match(csv,/"99"/);assert.match(csv,/unknown;a""b/);assert.match(csv,/computed_at/);});
