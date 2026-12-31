import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { crc32, inflateSync } from 'node:zlib';
import { createFixtures } from '../scripts/dive-fixtures.mjs';
import { makePlan } from '../scripts/dive-benchmark.mjs';

const { dir, manifest } = createFixtures();
after(() => rmSync(dir, { recursive: true, force: true }));
const root = join(dir, 'desktop');
const read = path => readFileSync(join(root, path));
const digest = (data, type = 'hex') => createHash('sha256').update(data).digest(type);

test('desktop starting material is repeatable and keeps all scoring keys outside the sandbox', t => {
  const repeat = createFixtures(7);
  t.after(() => rmSync(repeat.dir, { recursive:true, force:true }));
  assert.notEqual(dir, repeat.dir);
  assert.equal(repeat.manifest.planId, makePlan(7).plan.planId);
  assert.equal(manifest.planId, makePlan().plan.planId);
  assert.equal(repeat.manifest.inputsSHA256, manifest.inputsSHA256);
  assert.deepEqual(repeat.manifest.files, manifest.files);
  assert.equal(manifest.files.length, 14);
  assert.equal(manifest.measured, 0);
  assert.equal(manifest.desktopTasks, 60);
  assert.equal(Object.keys(manifest.apps).length, 6);
  const tasks = makePlan().plan.tasks.filter(t => t.track === 'desktop');
  for (const [app, group] of Object.entries(manifest.apps)) {
    assert.equal(group.appVerification, 'untested');
    assert.deepEqual(group.tasks, tasks.filter(t => t.app === app).map(t => t.id));
    assert.equal(group.tasks.length, 10);
    assert.ok(group.files.length > 0 && group.files.every(name => name.startsWith(app + '/')));
  }
  for (const { path, bytes, sha256 } of manifest.files) {
    const data = read(path);
    assert.equal(data.length, bytes);
    assert.equal(digest(data), sha256);
    assert.ok(!data.includes('predicates') && !data.includes('bootstrapDraws'));
  }
  assert.throws(() => createFixtures(-1));
});

test('the two RTFs, Finder structure and MOV payloads establish the specified transfer and navigation tasks', () => {
  const notes = read('TextEdit/清单.rtf').toString().replace(/\\u(-?\d+)\?/g, (_,code) =>
    String.fromCharCode(Number(code) & 65535));
  assert.equal(notes.match(/南站/g).length, 2);
  assert.equal(notes.match(/B07/g).length, 1);
  assert.match(notes, /黄昏场记.*A03.*B07.*C12.*备注/s);
  assert.match(read('TextEdit/交接.rtf').toString(), /\\fs42 \\par/);
  assert.deepEqual(readdirSync(join(root,'Finder')).sort(), ['交付','备选','素材']);
  for (const name of ['备选','交付']) assert.deepEqual(readdirSync(join(root,'Finder',name)), []);
  const files = readdirSync(join(root,'Finder/素材'));
  assert.deepEqual(files.map(v => v.split('.').at(-1)).sort(), ['mov','mov','mov','png','png','txt']);
  for (let i=1; i<=3; ++i) {
    const data = read(`Finder/素材/片段0${i}.mov`);
    const header = data.indexOf('mdat');
    const offset = data.readUInt32BE(data.indexOf('stco')+12);
    const frameSize = data.readUInt32BE(data.indexOf('stsz')+8);
    assert.equal(offset, header+4);
    assert.equal(frameSize, 320*180*2);
    assert.equal(data.readUInt32BE(header-4), frameSize*4*i+8);
    assert.equal(data.indexOf('moov'), offset+frameSize*4*i+4);
    assert.equal(data.readUInt32BE(data.indexOf('stsz')+12), 4*i);
    assert.ok(data.includes('2vuy'));
    assert.notDeepEqual(data.subarray(offset,offset+frameSize),data.subarray(offset+frameSize,offset+2*frameSize));
  }
});

test('Preview fixtures have three indexed PDF pages, two selectable IDs and a centered even grid', () => {
  const pdf = read('Preview/场记.pdf').toString('ascii');
  assert.equal(pdf.match(/\/Type \/Page /g).length,3);
  assert.equal(pdf.match(/\(B07\) Tj/g).length,2);
  assert.ok(pdf.indexOf('Shot duration') > pdf.indexOf('B07') && pdf.lastIndexOf('B07') < pdf.indexOf('END-32C'));
  const xref = Number(pdf.match(/startxref\n(\d+)/)[1]);
  assert.equal(pdf.slice(xref,xref+4),'xref');
  const entries = [...pdf.matchAll(/^(\d{10}) 00000 n /gm)];
  assert.equal(entries.length,9);
  entries.forEach(([_,offset],i) => assert.ok(pdf.slice(Number(offset)).startsWith(`${i+1} 0 obj`)));
  const png = read('Preview/校准网格.png');
  assert.equal(png.readUInt32BE(16),800);
  assert.equal(png.readUInt32BE(20),600);
  const start = png.indexOf('IDAT');
  const raw = inflateSync(png.subarray(start+4,start+4+png.readUInt32BE(start-4)));
  assert.equal(raw.length,600*2401);
  const color = (x,y) => raw.readUIntBE(y*2401+1+3*x,3);
  for (const x of [300,400,500]) assert.equal(color(x,250),0x203c55);
  for (const y of [200,300,400]) assert.equal(color(350,y),0x203c55);
  assert.notEqual(color(350,250), color(450,250));
});

test('offline form prevents submission and reports local state without an external page', () => {
  const html = read('Safari/场记.html').toString();
  assert.equal(html.match(/<article>/g).length,20);
  assert.equal(html.match(/<details /g).length,3);
  assert.equal(html.match(/<label>标题/g).length,2);
  assert.match(html, /href="#p10">第十段/);
  assert.match(html, /id="p7">第七段<\/h2><p><strong>潮汐<\/strong> /);
  assert.match(html, /connect-src 'none'; form-action 'none'; base-uri 'none'/);
  assert.doesNotMatch(html, /https?:|fetch\(|XMLHttpRequest|localStorage|sendBeacon/);
  const script = html.match(/<script>([\s\S]+)<\/script>/)[1];
  assert.ok(html.includes(`script-src 'sha256-${digest(script,'base64')}'`));
  const nodes = Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(([,id]) =>
    [id, { id, value:'', checked:false, hidden:false, addEventListener(type, fn) { this[type] = fn; } }]));
  const window = {};
  const document = { getElementById: id => nodes[id], querySelectorAll: () => [], activeElement:nodes.note };
  runInNewContext(script, { window, document, location:{hash:'#p10'} }, { timeout:1000 });
  assert.equal(window.diveInspect().attempts,0);
  nodes.second.value = '待复核';
  nodes.close.click();
  let prevented = false;
  nodes.form.submit({ preventDefault() { prevented = true; } });
  nodes.inspect.click();
  const state = JSON.parse(nodes.state.textContent);
  assert.equal(prevented,true);
  assert.deepEqual(state.titles,['','待复核']);
  assert.deepEqual([state.attempts,state.focus,state.notice,state.anchor], [1,'note',false,'#p10']);
});

// Read through the central directory independently of the generator's local headers.
function parts(file) {
  const data = read(file);
  const end = data.length-22, result = {};
  assert.equal(data.readUInt32LE(end),0x06054b50);
  let offset = data.readUInt32LE(end+16);
  for (let i=0; i<data.readUInt16LE(end+10); ++i) {
    assert.equal(data.readUInt32LE(offset),0x02014b50);
    const length = data.readUInt16LE(offset+28);
    const path = data.toString('utf8',offset+46,offset+46+length);
    const local = data.readUInt32LE(offset+42);
    assert.equal(data.readUInt32LE(local),0x04034b50);
    const start = local+30+length;
    const part = data.subarray(start,start+data.readUInt32LE(offset+24));
    assert.equal(crc32(part),data.readUInt32LE(offset+16));
    assert.ok(!part.includes('TargetMode="External"'));
    result[path] = part.toString();
    offset += 46+length;
  }
  assert.equal(offset,end);
  assert.ok(result['_rels/.rels'] && result['[Content_Types].xml']);
  return result;
}

test('editable slide shapes and the two-sheet workbook are separate native OOXML parts', () => {
  const deck = parts('Keynote/取景.pptx');
  assert.equal(deck['ppt/presentation.xml'].match(/<p:sldId /g).length,3);
  assert.match(deck['ppt/slides/slide1.xml'], /站台取景.*prst="ellipse"/);
  assert.match(deck['ppt/slides/slide2.xml'], /prst="ellipse".*prst="rect"/);
  assert.equal(deck['ppt/slides/slide3.xml'].match(/<p:sp>/g).length,1);
  assert.equal(deck['ppt/slideMasters/slideMaster1.xml'].match(/参考线/g).length,2);
  const book = parts('Numbers/镜头.xlsx');
  assert.match(book['xl/workbook.xml'], /name="镜头".*name="汇总"/);
  assert.match(book['xl/worksheets/sheet2.xml'], /<sheetData\/>/);
  const csv = read('Numbers/镜头.csv').toString().trim().split('\r\n');
  assert.equal(csv.length,4);
  csv.slice(1).forEach((row,i) => {
    const [id,seconds,state,note] = row.split(',');
    assert.equal(Number(seconds),2*(i+1));
    assert.equal(note,'');
    const xml = book['xl/worksheets/sheet1.xml'];
    assert.ok(xml.includes(`<t>${id}</t>`) && xml.includes(`<t>${state}</t>`) && xml.includes(`<v>${seconds}</v>`));
  });
});
