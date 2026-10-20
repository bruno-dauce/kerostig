// Date de derniere modification d'une page, pour le <lastmod> du sitemap.
//
// Avant, le sitemap ecrivait page.date, la date du fichier de gabarit : sur
// Cloudflare, ou le depot est clone a neuf a chaque deploiement, les 2 257 URL
// portaient la meme date, celle du deploiement. Chaque push sur main (collecte,
// modification d'un workflow) declarait tout le site modifie, ce qui appelle
// l'actualisation de pages inchangees. Un lastmod faux est pire qu'absent :
// quand la date n'est pas fiable, on l'omet.
//
// Fonctions pures, exportees pour test : le filtre Eleventy
// (eleventy.config.mjs) ne fait que les alimenter.

import { echeanceSoumission } from './echeance.mjs';

const JOUR_MS = 24 * 60 * 60 * 1000;

function ms(valeur) {
    if (valeur == null || valeur === '') return null;
    const t = typeof valeur === 'number' ? valeur : Date.parse(valeur);
    return Number.isNaN(t) ? null : t;
}

// Derniere date a laquelle la fiche d'un appel a change, en ms epoch, ou null.
//
// - dateModification, si le pipeline la porte (pas encore le cas : diffChecker
//   ne pose pubDate qu'a la creation d'un appel) ;
// - sinon pubDate, la date d'ajout. Pour un appel modifie depuis, elle retarde :
//   c'est volontaire, un lastmod trop ancien vaut mieux qu'un lastmod faux ;
// - la cloture : passe l'echeance et la tolerance, la fiche prend son bandeau
//   « appel clôturé » et sort des listes. Cette date est un changement de contenu.
export function lastmodAppel(call, { maintenant = Date.now(), toleranceJours = 7 } = {}) {
    if (!call) return null;
    const base = ms(call.dateModification) ?? ms(call.pubDate);
    if (base === null) return null;

    let cloture = null;
    const echeance = echeanceSoumission(call);
    if (echeance !== null) {
        const t = echeance + toleranceJours * JOUR_MS;
        if (t <= maintenant) cloture = t;
    }
    return cloture !== null && cloture > base ? cloture : base;
}

// La plus recente d'une liste de dates (ms ou null), ou null si aucune n'est fiable.
export function plusRecente(valeurs) {
    let max = null;
    for (const v of valeurs || []) {
        if (typeof v === 'number' && !Number.isNaN(v) && (max === null || v > max)) max = v;
    }
    return max;
}

export function enIso(valeurMs) {
    return typeof valeurMs === 'number' && !Number.isNaN(valeurMs) ? new Date(valeurMs).toISOString() : null;
}
