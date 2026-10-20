import test from 'node:test';
import assert from 'node:assert/strict';

import { lastmodAppel, plusRecente, enIso, plafonner } from './lastmodSitemap.mjs';

const JOUR = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-10-20T12:00:00Z');
const appel = (surcharge = {}) => ({ pubDate: '2026-09-06T10:00:00.000Z', dates: [], ...surcharge });
const echeance = (iso) => [{ date: iso, is_full_paper_submission_deadline: true }];

test('appel ouvert : sa date d ajout', () => {
    const c = appel({ dates: echeance('2027-01-01T00:00:00Z') });
    assert.equal(enIso(lastmodAppel(c, { maintenant: NOW })), '2026-09-06T10:00:00.000Z');
});

test('dateModification, quand le pipeline la porte, l emporte sur pubDate', () => {
    const c = appel({ dateModification: '2026-10-01T08:00:00.000Z' });
    assert.equal(enIso(lastmodAppel(c, { maintenant: NOW })), '2026-10-01T08:00:00.000Z');
});

// La fiche change quand l'appel se clot : bandeau, sortie des listes.
test('appel clos par son echeance : la date de cloture, echeance + tolerance', () => {
    const c = appel({ dates: echeance('2026-10-01T00:00:00Z') });
    assert.equal(enIso(lastmodAppel(c, { maintenant: NOW })), '2026-10-08T00:00:00.000Z');
});

test('echeance passee mais encore dans la tolerance : pas de cloture, la date d ajout', () => {
    const c = appel({ dates: echeance('2026-10-18T00:00:00Z') });
    assert.equal(enIso(lastmodAppel(c, { maintenant: NOW })), '2026-09-06T10:00:00.000Z');
});

test('une cloture anterieure a la date d ajout ne fait pas reculer la date', () => {
    const c = appel({ pubDate: '2026-10-10T00:00:00Z', dates: echeance('2026-09-01T00:00:00Z') });
    assert.equal(enIso(lastmodAppel(c, { maintenant: NOW })), '2026-10-10T00:00:00.000Z');
});

test('date illisible ou absente : null, le lastmod est omis', () => {
    assert.equal(lastmodAppel(appel({ pubDate: 'n/a' }), { maintenant: NOW }), null);
    assert.equal(lastmodAppel({}, { maintenant: NOW }), null);
    assert.equal(lastmodAppel(null), null);
});

test('plusRecente ignore les null et rend null s il n y a rien de fiable', () => {
    assert.equal(plusRecente([null, 5, 9, null, 7]), 9);
    assert.equal(plusRecente([null, NaN]), null);
    assert.equal(plusRecente([]), null);
    assert.equal(plusRecente(undefined), null);
});

test('une echeance a venir ne produit aucune date de cloture', () => {
    const c = appel({ pubDate: '2026-09-06T10:00:00.000Z', dates: echeance('2026-10-22T00:00:00Z') });
    // echeance + 7 jours = 2026-10-29, dans le futur : seule la date d ajout compte.
    assert.equal(enIso(lastmodAppel(c, { maintenant: NOW })), '2026-09-06T10:00:00.000Z');
});

test('aucun lastmod dans le futur : plafonne a l instant donne', () => {
    const futur = appel({ pubDate: '2027-01-01T00:00:00Z' });
    assert.equal(lastmodAppel(futur, { maintenant: NOW }), NOW);
    const modif = appel({ dateModification: '2026-12-31T00:00:00Z' });
    assert.equal(lastmodAppel(modif, { maintenant: NOW }), NOW);
    assert.equal(plafonner(NOW + JOUR, NOW), NOW);
    assert.equal(plafonner(NOW - JOUR, NOW), NOW - JOUR);
    assert.equal(plafonner(null, NOW), null);
});
