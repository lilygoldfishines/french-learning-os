import { describe, expect, it } from 'vitest';
import { all, db, remove, update } from './db';
import { addExpression, addVocab, emptyVocab, logError, recordCorrectUse, recordRecurrence, saveVocab, ValidationError } from './items';
import { deriveErrorStatus, displayLemma, normalize } from './rules';
import { bootstrap } from './bootstrap';
import { allowMoreNewToday, buildQueue, ensureCard, grade, Rating } from '../srs';
import { DEFAULT_SETTINGS, type ErrorEntry, type Grammar, type Vocab } from './types';
import { exportAll, restore, verifyBackup, vocabToCsv, csvToVocabItems, vocabToQuizlet } from '../io/backup';
import { buildPreview, commit, extractItems } from '../io/aiImport';

const noun = (lemma: string, gender: 'm' | 'f', article = gender === 'm' ? 'le' : 'la') => ({ ...emptyVocab(), lemma, article, gender, pos: 'noun' as const });

describe('vocab CRUD + gender', () => {
  it('adds, edits, searches and soft-deletes vocab; creates a review card', async () => {
    const v = await addVocab({ ...noun('tournage', 'm'), defEn: 'film shoot' });
    expect(v.gender).toBe('m');
    expect(await db.card.where('itemId').equals(v.id).count()).toBe(1);
    await saveVocab(v.id, { defZh: '拍摄' });
    const got = await db.vocab.get(v.id);
    expect(got?.defZh).toBe('拍摄');
    expect(got?.rev).toBe(2);
    const hits = (await all<Vocab>('vocab')).filter((x) => x.lemma.includes('tourn'));
    expect(hits).toHaveLength(1);
    await remove('vocab', v.id);
    expect(await all<Vocab>('vocab')).toHaveLength(0);
    expect((await db.card.where('itemId').equals(v.id).first())?.deletedAt).toBeTruthy();
  });

  it('rejects a noun without gender', async () => {
    await expect(addVocab({ ...emptyVocab(), lemma: 'maison', pos: 'noun', gender: 'none' })).rejects.toThrow(/阴阳性/);
    await expect(saveVocab((await addVocab(noun('maison', 'f'))).id, { gender: 'none' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('stores feminine and masculine correctly and round-trips through CSV', async () => {
    await addVocab(noun('scène', 'f'));
    await addVocab(noun('plan', 'm'));
    const rows = await all<Vocab>('vocab');
    const csv = vocabToCsv(rows);
    const back = csvToVocabItems(csv);
    expect(back.find((r) => r.lemma === 'scène')?.gender).toBe('f');
    expect(back.find((r) => r.lemma === 'plan')?.gender).toBe('m');
    expect(vocabToQuizlet(rows)).toContain('la scène (n.f)');
  });
});

describe('duplicates', () => {
  it('blocks exact duplicates and flags possible ones', async () => {
    await addVocab(noun('livre', 'm'));
    await expect(addVocab(noun('Livre', 'm'))).rejects.toThrow(/已存在/);
    await expect(addVocab(noun('livre', 'f'))).rejects.toThrow(/可能重复/);
    await addVocab(noun('livre', 'f'), { allowPossibleDup: true });
    expect(await all('vocab')).toHaveLength(2);
    expect(normalize("L’école")).toBe('école');
    expect(displayLemma({ lemma: 'apprenant', article: 'l’' })).toBe("l'apprenant");
    expect(displayLemma({ lemma: 'scène', article: 'la' })).toBe('la scène');
    const saved = await addVocab({ ...emptyVocab(), lemma: 'école', article: 'l’', gender: 'f', pos: 'noun' });
    expect(saved.article).toBe("l'");
  });
  it('blocks duplicate expressions', async () => {
    await addExpression({ text: 'avoir le cafard', examples: [] });
    await expect(addExpression({ text: ' Avoir  le cafard ', examples: [] })).rejects.toThrow();
  });
});

describe('error bank', () => {
  it('merges similar errors and counts recurrences', async () => {
    const a = await logError({ original: 'je suis allé à la France', corrected: 'je suis allé en France', errorType: 'preposition', grammarRef: 'prépositions + pays' });
    const b = await logError({ original: 'il habite à la Chine', corrected: 'il habite en Chine', errorType: 'preposition', grammarRef: 'Prépositions + pays' }, { merge: true });
    expect(b.merged).toBe(true);
    expect(b.id).toBe(a.id);
    expect((await db.error.get(a.id))?.occurrences).toHaveLength(2);
  });

  it('is not verified after one correction; needs 2 uses ≥7 days apart after last occurrence', () => {
    const e = { occurrences: [{ date: '2026-11-01T10:00:00Z' }], correctUses: [] as string[] };
    expect(deriveErrorStatus(e)).toBe('open');
    expect(deriveErrorStatus({ ...e, correctUses: ['2026-11-02T10:00:00Z'] })).toBe('practicing');
    expect(deriveErrorStatus({ ...e, correctUses: ['2026-11-02T10:00:00Z', '2026-11-05T10:00:00Z'] })).toBe('practicing');
    expect(deriveErrorStatus({ ...e, correctUses: ['2026-11-02T10:00:00Z', '2026-11-10T10:00:00Z'] })).toBe('verified');
    // a new occurrence after verification reopens it
    expect(deriveErrorStatus({ occurrences: [...e.occurrences, { date: '2026-11-12T00:00:00Z' }], correctUses: ['2026-11-02T10:00:00Z', '2026-11-10T10:00:00Z'] })).toBe('open');
  });

  it('updates status through recordCorrectUse / recordRecurrence', async () => {
    const { id } = await logError({ original: 'la problème', corrected: 'le problème', errorType: 'gender', date: '2026-10-01T00:00:00Z' });
    await recordCorrectUse(id, '2026-10-05T00:00:00Z');
    expect((await db.error.get(id))?.status).toBe('practicing');
    await recordCorrectUse(id, '2026-10-20T00:00:00Z');
    expect((await db.error.get(id))?.status).toBe('verified');
    await recordRecurrence(id);
    expect((await db.error.get(id))?.status).toBe('open');
  });
});

describe('spaced repetition', () => {
  it('schedules after grading and respects the new-card cap', async () => {
    for (let i = 0; i < 20; i++) await addVocab(noun(`mot${i}`, 'm'));
    const s = { ...DEFAULT_SETTINGS, dailyNewLimit: 5 };
    const now = new Date('2026-11-16T09:00:00');
    let q = await buildQueue(s, now);
    expect(q.fresh).toHaveLength(5);
    await grade(q.fresh[0].id, Rating.Good, s, now);
    await grade(q.fresh[1].id, Rating.Easy, s, now);
    const easy = await db.card.get(q.fresh[1].id);
    expect(Date.parse(easy!.due)).toBeGreaterThan(now.getTime() + 86400000); // Easy on a new card → days out
    expect(await db.reviewLog.count()).toBe(2);
    q = await buildQueue(s, now);
    expect(q.newToday).toBe(2);
    expect(q.fresh).toHaveLength(3);
  });

  it('conjugation practice does not use up the main new-card limit; "learn more today" raises it', async () => {
    for (let i = 0; i < 17; i++) await addVocab(noun(`mot${i}`, 'm'));
    const s = { ...DEFAULT_SETTINGS, dailyNewLimit: 15 };
    const now = new Date('2026-11-17T00:30:00');
    let q = await buildQueue(s, now);
    for (const c of q.fresh.slice(0, 13)) await grade(c.id, Rating.Good, s, now);
    // two conjugation cards learned today (the bug: these counted toward the 15)
    for (const v of ['être|PRESENT', 'avoir|PRESENT']) {
      const c = await ensureCard('conj', v);
      await grade(c.id, Rating.Good, s, now);
    }
    q = await buildQueue(s, now);
    expect(q.newToday).toBe(13);
    expect(q.fresh).toHaveLength(2);
    expect(q.freshWaiting).toBe(2);
    await allowMoreNewToday(5, now);
    q = await buildQueue(s, now);
    expect(q.fresh).toHaveLength(4);
    expect(q.freshWaiting).toBe(0);
    // the extra is for today only
    const tomorrow = await buildQueue(s, new Date('2026-11-18T09:00:00'));
    expect(tomorrow.newLimit).toBe(15);
  });

  it('defers overdue reviews beyond the daily cap', async () => {
    for (let i = 0; i < 6; i++) await addVocab(noun(`vieux${i}`, 'm'));
    const s = { ...DEFAULT_SETTINGS, dailyReviewLimit: 4 };
    const t0 = new Date('2026-10-01T09:00:00');
    for (const c of await db.card.toArray()) await grade(c.id, Rating.Easy, s, t0);
    const later = new Date('2027-03-01T09:00:00');
    const q = await buildQueue(s, later);
    expect(q.due).toHaveLength(4);
    expect(q.overdueDeferred).toBe(2);
  });
});

describe('backup', () => {
  it('exports, verifies, detects tampering, and restores (replace + merge)', async () => {
    await bootstrap();
    await addVocab(noun('montage', 'm'));
    const b = await exportAll();
    expect((await verifyBackup(JSON.parse(JSON.stringify(b)))).ok).toBe(true);
    const tampered = JSON.parse(JSON.stringify(b));
    tampered.data.vocab[0].lemma = 'hacked';
    expect((await verifyBackup(tampered)).ok).toBe(false);

    const id = (await all<Vocab>('vocab'))[0].id;
    await update<Vocab>('vocab', id, { defZh: '剪辑（新）' });
    const merged = await restore(b, 'merge');
    expect((await db.vocab.get(id))?.defZh).toBe('剪辑（新）'); // older backup copy does not overwrite newer local
    expect(merged.added).toBe(0);

    await db.vocab.clear();
    const rep = await restore(b, 'replace');
    expect(rep.added).toBeGreaterThan(0);
    expect((await db.vocab.get(id))?.lemma).toBe('montage');
    expect(await db.grammar.count()).toBeGreaterThan(40);
  });
});

describe('AI import', () => {
  it('validates, previews duplicates, never overwrites, and commits only confirmed rows', async () => {
    await addVocab(noun('caméra', 'f'));
    await logError({ original: 'la problème', corrected: 'le problème', errorType: 'gender' });
    const json = JSON.stringify({
      vocab: [
        { lemma: 'la caméra', pos: 'noun', defEn: 'camera' }, // exact dup (article-derived gender)
        { lemma: 'le cadrage', pos: 'noun', defEn: 'framing' }, // new, gender inferred from article
        { lemma: 'repérage', pos: 'noun' }, // invalid: noun with no gender
        { lemma: 'tourner', pos: 'verb', defEn: 'to shoot' },
      ],
      errors: [{ original: 'la système', corrected: 'le problème', errorType: 'gender' }],
      bogus: [],
    });
    const { items, problems } = extractItems('```json\n' + json + '\n```');
    expect(problems).toContain('忽略未知字段：bogus');
    const rows = await buildPreview(items);
    expect(rows.map((r) => r.status)).toEqual(['duplicate', 'new', 'invalid', 'new', 'similar-error']);
    expect(rows[1].data?.gender).toBe('m');
    const before = (await all<Vocab>('vocab'))[0];
    const rep = await commit(rows);
    expect(rep).toMatchObject({ added: 2, merged: 1, skipped: 2 });
    const after = await db.vocab.get(before.id);
    expect(after?.updatedAt).toBe(before.updatedAt);
    const errs = await all<ErrorEntry>('error');
    expect(errs).toHaveLength(1);
    expect(errs[0].occurrences).toHaveLength(2);
  });

  it('reports JSON syntax errors and schema errors readably', async () => {
    expect(extractItems('{oops').problems[0]).toMatch(/JSON 格式错误/);
    const rows = await buildPreview(extractItems(JSON.stringify({ schema: 'flos.vocab.v1', items: [{ lemma: 'x', pos: 'nom' }] })).items);
    expect(rows[0].status).toBe('invalid');
    expect(rows[0].issues[0]).toMatch(/pos/);
  });
});

describe('parseBatchLine', async () => {
  const { parseBatchLine, guessArticle } = await import('./rules');
  it.each([
    ["l' assiette (f.)", 'assiette', "l'", 'f'],
    ["l’huile (f.)", 'huile', "l'", 'f'],
    ['la pomme (f.)', 'pomme', 'la', 'f'],
    ["l'arbre n.m.", 'arbre', "l'", 'm'],
    ["l'eau [f]", 'eau', "l'", 'f'],
    ["l'hôtel （阳）", 'hôtel', "l'", 'm'],
    ["l'image (阴性)", 'image', "l'", 'f'],
    ["l'ami m", 'ami', "l'", 'm'],
    ['le cadrage', 'cadrage', 'le', 'm'],
  ])('%s', (line, lemma, article, gender) => {
    const p = parseBatchLine(`${line} | x | y`, 'verb');
    expect(p).toMatchObject({ lemma, article, gender, pos: 'noun', defEn: 'x', defZh: 'y' });
  });
  it('leaves non-nouns and words ending in m/f alone', () => {
    expect(parseBatchLine('tourner | to shoot', 'verb')).toMatchObject({ lemma: 'tourner', pos: 'verb', gender: undefined });
    expect(parseBatchLine('chef', 'adjective')).toMatchObject({ lemma: 'chef', pos: 'adjective' });
    expect(parseBatchLine("l'acteur", 'verb')).toMatchObject({ lemma: 'acteur', article: "l'", gender: undefined, pos: 'noun' });
  });
  it('does not read "le" off the front of a word', () => {
    expect(guessArticle('lexique')).toEqual({ lemma: 'lexique' });
    expect(guessArticle('laver')).toEqual({ lemma: 'laver' });
  });
});

describe('batch lines for expressions and grammar', async () => {
  const { parseExpressionLine, parseGrammarLine, parseBatchLine } = await import('./rules');
  it('expression: meanings in either order, Chinese ；kept whole', () => {
    expect(parseExpressionLine('avoir le cafard | to feel down | 情绪低落')).toEqual({ text: 'avoir le cafard', defEn: 'to feel down', defZh: '情绪低落', examples: [] });
    expect(parseExpressionLine('ça marche | 行；可以 | it works')).toEqual({ text: 'ça marche', defEn: 'it works', defZh: '行；可以', examples: [] });
    expect(parseExpressionLine('à la limite')).toEqual({ text: 'à la limite', defEn: undefined, defZh: undefined, examples: [] });
  });
  it('grammar: level from a field or [B2], explanation language detected', () => {
    expect(parseGrammarLine("le subjonctif après bien que | bien que + subj. | 让步从句 | Bien qu'il pleuve. | B2", 'B1')).toEqual({
      name: 'le subjonctif après bien que', cefr: 'B2', structure: 'bien que + subj.', explanationZh: '让步从句', explanationEn: undefined, correctExamples: ["Bien qu'il pleuve."],
    });
    expect(parseGrammarLine('[c1] la mise en relief | | emphasis', 'B1')).toMatchObject({ name: 'la mise en relief', cefr: 'C1', structure: undefined, explanationEn: 'emphasis' });
    expect(parseGrammarLine('le gérondif', 'A2')).toMatchObject({ name: 'le gérondif', cefr: 'A2', correctExamples: [] });
    expect(parseGrammarLine('conditionnel présent表假设 | si + imparfait, conditionnel présent | 与现实相反的假设 | La pression écraserait un sous-marin. | B1–B2', 'C1'))
      .toMatchObject({ cefr: 'B1', correctExamples: ['La pression écraserait un sous-marin.'] });
  });
  it('vocab: with "|" a Chinese ； no longer splits the line', () => {
    expect(parseBatchLine('la scène | scene | 场景；舞台', 'noun')).toMatchObject({ defZh: '场景；舞台' });
    expect(parseBatchLine('tourner;to shoot;拍摄', 'verb')).toMatchObject({ lemma: 'tourner', defEn: 'to shoot', defZh: '拍摄' });
  });
});

describe('learn queue', () => {
  it('mixes kinds, includes grammar points with content, filters by kind, and hands learnt items to review', async () => {
    const { buildLearnQueue, learn } = await import('../srs');

    await bootstrap(); // 59 built-in grammar points, all empty → not learnable
    await addVocab(noun('cadrage', 'm'));
    await addExpression({ text: 'avoir le cafard', defZh: '情绪低落', defEn: '', context: '', register: 'courant', category: '', examples: [], dialogue: '', naturalness: '', notes: '' });
    const g = (await all<Grammar>('grammar'))[0];
    const s = { ...DEFAULT_SETTINGS, dailyNewLimit: 15 };
    const now = new Date('2026-11-17T09:00:00');

    let q = await buildLearnQueue(s, undefined, now);
    expect(q.entries.map((e) => e.itemType)).toEqual(['vocab', 'expression']);
    await update<Grammar>('grammar', g.id, { structure: 'être + participe passé' });
    q = await buildLearnQueue(s, undefined, now);
    expect(q.entries.map((e) => e.itemType)).toEqual(['vocab', 'expression', 'grammar']);
    expect(q.byType).toEqual({ vocab: 1, expression: 1, grammar: 1 });
    expect((await buildLearnQueue(s, ['grammar'], now)).entries).toHaveLength(1);

    const gEntry = q.entries[2];
    expect(gEntry.cardId).toBeUndefined();
    await learn(gEntry, Rating.Good, s);
    q = await buildLearnQueue(s, undefined, new Date());
    expect(q.entries.map((e) => e.itemType)).toEqual(['vocab', 'expression']);
    expect(q.newToday).toBe(1);
    const rq = await buildQueue(s, new Date(Date.now() + 15 * 60000));
    expect(rq.due.map((c) => c.itemType)).toEqual(['grammar']); // comes back in review shortly
    await update<Grammar>('grammar', (await all<Grammar>('grammar'))[1].id, { structure: 'x', skipped: true });
    expect((await buildLearnQueue(s)).byType.grammar ?? 0).toBe(0); // skipped points stay out
  });
});

describe('examples in batch lines', async () => {
  const { parseBatchLine, parseExpressionLine, isExampleLine, exampleFromLine } = await import('./rules');
  it('vocab: 4th field is the example, the rest are its translations sorted by script', () => {
    expect(parseBatchLine('la scène | scene | 场景 | On tourne la scène ce soir. | 今晚拍这场戏。 | We shoot it tonight.', 'noun').examples)
      .toEqual([{ fr: 'On tourne la scène ce soir.', en: 'We shoot it tonight.', zh: '今晚拍这场戏。' }]);
    expect(parseBatchLine('tourner | to shoot | | Nous tournons à Paris.', 'verb')).toMatchObject({ defZh: undefined, examples: [{ fr: 'Nous tournons à Paris.' }] });
    expect(parseBatchLine('la scène | scene | 场景', 'noun').examples).toEqual([]);
  });
  it('expression: example after the two meanings', () => {
    expect(parseExpressionLine("avoir le cafard | to feel down | 情绪低落 | J'ai le cafard. | 我心情不好。")).toEqual({
      text: 'avoir le cafard', defEn: 'to feel down', defZh: '情绪低落', examples: [{ fr: "J'ai le cafard.", zh: '我心情不好。' }],
    });
  });
  it('continuation lines', () => {
    for (const l of ['- Il pleut. | It rains.', '• Il pleut.', '例：Il pleut。', 'ex: Il pleut.', '  – Il pleut.']) expect(isExampleLine(l)).toBe(true);
    for (const l of ['la pluie | rain', "l'eau (f.)", 'tourner']) expect(isExampleLine(l)).toBe(false);
    expect(exampleFromLine('- Il pleut. | 下雨了。 | It rains.')).toEqual({ fr: 'Il pleut.', en: 'It rains.', zh: '下雨了。' });
  });
});
