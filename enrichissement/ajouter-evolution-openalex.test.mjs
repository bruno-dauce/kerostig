import test from 'node:test';
import assert from 'node:assert/strict';

import { evolutionDepuisSource, appliquerEvolution } from './ajouter-evolution-openalex.mjs';

const an = (year, works_count, oa_works_count = 0, cited_by_count = 0) =>
    ({ year, works_count, oa_works_count, cited_by_count });

// Ordre volontairement melange : OpenAlex ne garantit pas le tri.
const source = {
    id: 'https://openalex.org/S1',
    cited_by_count: 5000,
    summary_stats: { i10_index: 321 },
    counts_by_year: [an(2026, 5), an(2020, 40), an(2024, 60, 30), an(2021, 40), an(2022, 50), an(2023, 55), an(2025, 70, 35)],
};

test('exclut l\'annee courante et trie par annee', () => {
    const e = evolutionDepuisSource(source, 2026);
    assert.deepEqual(e.annees.map((a) => a.annee), [2020, 2021, 2022, 2023, 2024, 2025]);
    assert.equal(e.premiere_annee_openalex, 2020);
});

test('compare trois ans a trois ans', () => {
    const e = evolutionDepuisSource(source, 2026);
    assert.equal(e.variation.moyenne_recente, 62);       // (55+60+70)/3 = 61,67
    assert.equal(e.variation.moyenne_precedente, 43);    // (40+40+50)/3 = 43,33
    assert.equal(e.variation.pourcentage, 42);
});

test('part d\'acces ouvert sur la derniere annee complete', () => {
    assert.equal(evolutionDepuisSource(source, 2026).part_acces_ouvert_derniere_annee, 50);
});

test('pas de variation sous six annees completes, mais le graphique reste', () => {
    const court = { ...source, counts_by_year: [an(2023, 10), an(2024, 12), an(2025, 14)] };
    const e = evolutionDepuisSource(court, 2026);
    assert.equal(e.variation, null);
    assert.equal(e.annees.length, 3);
});

test('rien a afficher sous trois annees avec des articles', () => {
    const maigre = { ...source, counts_by_year: [an(2024, 0), an(2025, 12)] };
    assert.equal(evolutionDepuisSource(maigre, 2026), null);
    assert.equal(evolutionDepuisSource(null, 2026), null);
    assert.equal(evolutionDepuisSource({}, 2026), null);
});

test('ne garde que les dix dernieres annees completes', () => {
    const longue = { ...source, counts_by_year: Array.from({ length: 30 }, (_, i) => an(1996 + i, 10)) };
    const e = evolutionDepuisSource(longue, 2026);
    assert.equal(e.annees.length, 10);
    assert.equal(e.annees[9].annee, 2025);
    assert.equal(e.premiere_annee_openalex, 1996);
});

test('appliquerEvolution joint par openalex_id et ne touche pas au reste', () => {
    const journaux = {
        A: { titre: 'A', mirabel: { trouve: true }, metriques: { found: true, openalex_id: 'https://openalex.org/S1', h_index: 9 } },
        B: { titre: 'B', metriques: { found: true, openalex_id: 'https://openalex.org/S404' } },
        C: { titre: 'C', metriques: { found: false, openalex_id: null } },
    };
    const parId = new Map([['https://openalex.org/S1', source]]);
    const r = appliquerEvolution(journaux, parId, 2026);
    assert.equal(r.ajoutees, 1);
    assert.equal(r.sansSource, 1);
    assert.deepEqual(r.journaux.A.mirabel, { trouve: true });
    assert.equal(r.journaux.A.metriques.h_index, 9);
    assert.ok(r.journaux.A.metriques.evolution);
    assert.equal(r.journaux.B.metriques.evolution, undefined);
    assert.equal(r.journaux.C.metriques.evolution, undefined);
});
