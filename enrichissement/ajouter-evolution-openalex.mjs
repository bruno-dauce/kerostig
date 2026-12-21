// Ajoute metriques.evolution a chaque entree de www/_data/journals.json, a partir
// des reponses OpenAlex deja gardees dans le cache local de enrichir-revues.mjs
// (enrichissement/.cache-enrichissement/openalex_*.json). Aucun appel reseau.
//
// Pourquoi un script a part : enrichir-revues.mjs regenere journals.json depuis le
// CSV et ecraserait ce que les passes suivantes y ont ajoute (Mir@bel, francophone,
// rangs en conflit, corrections d'ISSN). Ici, on ne touche qu'a metriques.evolution.
//
// Jointure : openalex_id de la revue, jamais le nom (cf. CLAUDE.md, jointure par
// identifiant). Une revue sans reponse en cache, ou dont l'historique est trop
// court pour un graphique, ne recoit pas la cle : la fiche n'affiche alors rien.
//
// Usage : node enrichissement/ajouter-evolution-openalex.mjs [--dry-run]
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DOSSIER_SCRIPT = dirname(fileURLToPath(import.meta.url));
const JOURNALS = join(DOSSIER_SCRIPT, "..", "www", "_data", "journals.json");
const DOSSIER_CACHE = join(DOSSIER_SCRIPT, ".cache-enrichissement");

const NB_ANNEES = 10;     // annees completes gardees pour le graphique
const MIN_ANNEES = 3;     // en dessous, pas de graphique

// Fonction pure, exportee pour test. `src` est un objet source OpenAlex.
// Renvoie null quand il n'y a rien d'assez solide a afficher.
export function evolutionDepuisSource(src, anneeCourante) {
    if (!src || !Array.isArray(src.counts_by_year)) return null;

    // L'ordre du tableau n'est pas garanti : on trie par annee. L'annee courante
    // est exclue, elle est partielle.
    const completes = src.counts_by_year
        .filter((y) => Number.isInteger(y.year) && y.year < anneeCourante)
        .sort((a, b) => a.year - b.year);

    const avecArticles = completes.filter((y) => (y.works_count || 0) > 0);
    if (avecArticles.length < MIN_ANNEES) return null;

    const annees = completes.slice(-NB_ANNEES).map((y) => ({
        annee: y.year,
        articles: y.works_count || 0,
        acces_ouvert: y.oa_works_count ?? null,
    }));

    // Moyenne des trois dernieres annees completes contre les trois precedentes.
    // Trois ans lissent le retard d'indexation d'OpenAlex sur la derniere annee.
    let variation = null;
    if (completes.length >= 6) {
        const moy = (liste) => liste.reduce((a, y) => a + (y.works_count || 0), 0) / liste.length;
        const recentes = completes.slice(-3);
        const precedentes = completes.slice(-6, -3);
        const avant = moy(precedentes);
        if (avant > 0) {
            variation = {
                periode_recente: [recentes[0].year, recentes[2].year],
                periode_precedente: [precedentes[0].year, precedentes[2].year],
                moyenne_recente: Math.round(moy(recentes)),
                moyenne_precedente: Math.round(avant),
                pourcentage: Math.round(((moy(recentes) - avant) / avant) * 100),
            };
        }
    }

    // Part d'articles en acces ouvert sur la derniere annee complete.
    const derniere = annees[annees.length - 1];
    const partAo = derniere.articles > 0 && derniere.acces_ouvert != null
        ? Math.round((derniere.acces_ouvert / derniere.articles) * 100)
        : null;

    return {
        annees,
        // Plus ancienne annee ou OpenAlex voit un article : approximation, pas une
        // date de creation de la revue.
        premiere_annee_openalex: avecArticles[0].year,
        variation,
        part_acces_ouvert_derniere_annee: partAo,
        citations_total: src.cited_by_count ?? null,
        i10_index: src.summary_stats?.i10_index ?? null,
    };
}

function chargerCache() {
    const parId = new Map();
    if (!existsSync(DOSSIER_CACHE)) return parId;
    for (const f of readdirSync(DOSSIER_CACHE)) {
        if (!f.startsWith("openalex_")) continue;
        try {
            const s = JSON.parse(readFileSync(join(DOSSIER_CACHE, f), "utf8"));
            if (s && s.id) parId.set(s.id, s);
        } catch { /* fichier de cache corrompu : ignore */ }
    }
    return parId;
}

// Fonction pure : renvoie le nouveau journals.json et le nombre d'entrees touchees.
export function appliquerEvolution(journaux, parId, anneeCourante) {
    const sortie = {};
    let ajoutees = 0, sansSource = 0, tropCourtes = 0;
    for (const [cle, revue] of Object.entries(journaux)) {
        const m = revue.metriques;
        const src = m && m.openalex_id ? parId.get(m.openalex_id) : undefined;
        if (!src) { if (m && m.openalex_id) sansSource++; sortie[cle] = revue; continue; }
        const evolution = evolutionDepuisSource(src, anneeCourante);
        if (!evolution) { tropCourtes++; sortie[cle] = revue; continue; }
        sortie[cle] = { ...revue, metriques: { ...m, evolution } };
        ajoutees++;
    }
    return { journaux: sortie, ajoutees, sansSource, tropCourtes };
}

function main() {
    const dryRun = process.argv.includes("--dry-run");
    const brut = readFileSync(JOURNALS, "utf8");
    const crlf = brut.includes("\r\n");
    const journaux = JSON.parse(brut);
    const { journaux: sortie, ajoutees, sansSource, tropCourtes } =
        appliquerEvolution(journaux, chargerCache(), new Date().getFullYear());
    console.log(`[evolution] ${ajoutees} revue(s) enrichie(s), ${tropCourtes} historique(s) trop court(s), ${sansSource} sans reponse en cache`);
    if (dryRun) return;
    let texte = JSON.stringify(sortie, null, 2);
    if (crlf) texte = texte.replace(/\n/g, "\r\n");
    writeFileSync(JOURNALS, texte, "utf8");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
