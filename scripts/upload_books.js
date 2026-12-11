#!/usr/bin/env node
// מעלה קבצי ספרים (txt, md, pdf) למאגר File Search של Gemini.
// שימוש:
//   GEMINI_API_KEY=<מפתח> node scripts/upload_books.js <תיקיית הספרים> [שם מאגר קיים]
// בלי שם מאגר, נוצר מאגר חדש. בסוף מודפס השם שמדביקים ב-FILE_SEARCH_STORE ב-Render.
import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';

const [folder, existingStore] = process.argv.slice(2);
const apiKey = (process.env.GEMINI_API_KEY || (process.env.GEMINI_API_KEYS || '').split(',')[0] || '').trim();
if (!folder || !apiKey) {
  console.error('Usage: GEMINI_API_KEY=<key> node scripts/upload_books.js <books folder> [existing store name]');
  process.exit(1);
}
const files = fs.readdirSync(folder).filter(f => /\.(txt|md|pdf)$/i.test(f)).map(f => path.join(folder, f));
if (!files.length) { console.error('No .txt, .md or .pdf files in ' + folder); process.exit(1); }

const ai = new GoogleGenAI({ apiKey });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const run = async () => {
  let store = existingStore;
  if (!store) {
    const s = await ai.fileSearchStores.create({ config: { displayName: 'torah-library' } });
    store = s.name;
    console.log('Created store ' + store);
  }
  for (const file of files) {
    const name = path.basename(file);
    let op = await ai.fileSearchStores.uploadToFileSearchStore({ file, fileSearchStoreName: store, config: { displayName: name } });
    while (!op.done) { await sleep(3000); op = await ai.operations.get({ operation: op }); }
    if (op.error) console.error('Failed: ' + name + ' ' + JSON.stringify(op.error));
    else console.log('Uploaded: ' + name);
  }
  console.log('\nFILE_SEARCH_STORE=' + store);
};
run().catch(e => { console.error(e.message); process.exit(1); });
