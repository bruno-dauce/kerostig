import { promises as fs } from 'fs';

import { parse } from './llmParser.mjs'
import { clean, estMetaTitreGenerique, slugUnique } from './dataPreparation.mjs';
import { echeanceDepassee, joursDepuisEcheance } from './echeance.mjs';

// Delai apres l'echeance de soumission au-dela duquel un appel encore actif
// est archive d'office. Plus large que la tolerance d'affichage de 7 jours
// (eleventy.config.mjs) : on masque vite, on ne touche aux donnees qu'a coup sur.
const JOURS_APRES_ECHEANCE = 30;

// Le tri par pubDate seul n'etait pas un ordre total : au 2026-08-31, 644 des
// 703 appels partageaient leur pubDate avec au moins un autre, dont 207 a la
// meme milliseconde. Array.sort etant stable, ces ex aequo conservaient
// l'ordre d'entree -- lequel change d'un passage a l'autre selon que l'appel
// arrive par la branche des nouveaux ou par celle des anciens. Des blocs
// entiers permutaient : 53 000 lignes de diff sur calls.json pour un seul
// appel ajoute, un historique Git illisible, et une vraie perte de donnees
// indetectable a la revue.
//
// Le slug departage : il est unique sur l'ensemble des appels (verifie,
// 703/703). Comparaison par unites de code plutot que localeCompare, dont le
// resultat depend de l'ICU de la machine -- le poste Windows et le runner
// Linux doivent produire exactement le meme fichier.
//
// Un pubDate absent ou illisible rend NaN, qui est faux : on retombe alors
// sur le slug, donc l'ordre reste defini meme sur donnee abimee.
// Fonction pure, exportee pour test.
export function trierAppels(calls) {
    return [...calls].sort((a, b) => {
        const parDate = new Date(b.pubDate) - new Date(a.pubDate);
        if (parDate) return parDate;
        if (a.slug === b.slug) return 0;
        return a.slug < b.slug ? -1 : 1;
    });
}

// Une remontee amputee de plus de la moitie est traitee comme un echec, pas
// comme un retrait. Seuil calibre sur l'historique du depot : la variation de
// routine d'un scraper d'un passage a l'autre vaut 1 a 3 appels. Les grosses
// chutes constatees (ojsfr 8->2, sage 51->42) viennent de l'archivage par
// echeance, qui opere en aval de cette detection sur resultCalls -- elles ne
// remontent donc jamais ici et ne peuvent pas declencher de faux positif.
const CHUTE_RATIO = 0.5;
// Plancher absolu, pour que les petits producteurs (AFC, DM, RE) ne soient pas
// geles sur un depart d'un ou deux appels, ou la moitie est vite atteinte.
const CHUTE_PLANCHER = 5;

// Un scraper qui alimentait la base et qui rentre brutalement bredouille a
// bien plus probablement echoue en silence (site injoignable, anti-bot, HTML
// refondu) qu'assiste au retrait simultane de tous ses appels. Des un appel
// actif au passage precedent contre zero au passage courant, on le signale et
// on gele ses appels au lieu de les archiver, la decision de vrai retrait
// restant humaine. Pas de seuil plancher sur ce cas : les petits producteurs
// (AFC, AGRH, DM, RE, SAGE) mouraient en silence tant qu'il en existait un.
// Meme traitement pour une chute brutale sans aller jusqu'a zero (motif
// 'chute') : une pagination interrompue en cours de route rendait une liste
// tronquee, et les appels manquants partaient en archive sans un mot parce que
// seul le zero exact etait surveille.
// Le comptage cote ancien ne retient que les appels actifs : un scraper dont
// tous les appels sont deja archives n'a plus rien a perdre, il n'alerte donc
// qu'une fois, au passage ou il tombe.
// Fonction pure, exportee pour pouvoir etre testee isolement.
export function detecterScrapersVides(newCalls, oldCalls, ranAbbreviations) {
    if (!ranAbbreviations) return [];
    const compter = (calls) => {
        const total = new Map();
        for (const call of calls) {
            total.set(call.abbreviation, (total.get(call.abbreviation) || 0) + 1);
        }
        return total;
    };
    const nouveaux = compter(newCalls);
    const anciensActifs = compter(oldCalls.filter(call => call.active));
    return ranAbbreviations
        .map(abbr => ({
            abbreviation: abbr,
            avant: anciensActifs.get(abbr) || 0,
            apres: nouveaux.get(abbr) || 0,
        }))
        .filter(({ avant, apres }) => {
            if (avant === 0) return false;
            if (apres === 0) return true;
            return apres < avant * CHUTE_RATIO && avant - apres >= CHUTE_PLANCHER;
        })
        .map(compte => ({ ...compte, motif: compte.apres === 0 ? 'zero' : 'chute' }));
}

// Un appel issu d'une source de type archive permanente (CUP, Decisions
// Marketing, Revue de l'Entrepreneuriat, RIPME) est re-remonte a chaque
// passage : la boucle des nouveaux le repositionne en active:true, puis
// l'archivage par echeance le rebascule aussitot en false. L'etat sur disque
// ne bouge pas d'un run a l'autre, mais le message d'archivage se repetait
// chaque fois -- 34 lignes le 2026-08-24, dont une pour un appel clos depuis
// 646 jours. A la lecture du log, cela donnait une hecatombe quotidienne la
// ou il ne se passait rien. On ne journalise donc que le premier archivage,
// celui qui change reellement l'etat. Fonction pure, exportee pour test.
export function estNouvelArchivage(ancienAppel) {
    return !ancienAppel || ancienAppel.active !== false;
}

// Un contentHash prefixe "reset:" marque une reextraction forcee (cf commit
// b8e32f760) : le hash ne correspond plus a la page, mais celle-ci n'a pas
// change. Fonction pure, exportee pour test.
export function estReinitialisation(ancienAppel) {
    return String(ancienAppel?.contentHash ?? '').startsWith('reset:');
}

// ranAbbreviations : abbreviations des scrapers effectivement lances ce run
// (cf pageController.mjs / --only). Un ancien appel dont l'abbreviation
// n'est pas dans cette liste vient d'un scraper qui n'a pas tourne cette
// fois -- on ne le touche pas (ni active:false, ni gracePeriod), sinon
// --only marque a tort tous les appels des autres scrapers comme disparus.
// null = comportement d'origine (tous les scrapers consideres comme lances).
//
// revuesBloquees : [{ abbreviation, issn }], revues qu'un scraper n'a pas pu
// lire ce run (challenge Cloudflare non franchi, cf wileyScraper.mjs). Leurs
// anciens appels sont conserves tels quels : un blocage ne dit rien de
// l'existence d'un appel, et le gel du scraper entier (detecterScrapersVides)
// ne se declenche pas quand seules quelques revues manquent. La cle inclut
// l'abbreviation : un blocage chez un scraper ne protege pas les appels d'un
// autre qui partagerait l'ISSN.
// Un metaTitle generique ("Call for papers", sans plus de precision) ne dit
// rien du contenu : deux appels differents d'une meme source qui le rendent
// produiraient le meme slug de base. Pour un appel neuf, on reprend alors le
// titre extrait par le modele -- disponible seulement apres parse(), donc
// hors de dataPreparation.generateSlug. Vu une fois sur SAGE
// (sage-call-for-papers, fusionne le 2026-09-28 avec
// sage-imaginer-la-post-croissance) : le but est qu'une prochaine occurrence
// ne recree pas ce doublon.
// Fonction pure (a l'effet de bord pres sur slugsVus, partage avec
// integrateCalls), exportee pour test : evite de faire passer un test par le
// vrai parse() (appel a l'API du modele).
export async function resoudreSlugAppelNeuf(newCall, slugsVus) {
    if (estMetaTitreGenerique(newCall.metaTitle) && newCall.title) {
        return slugUnique(newCall.abbreviation, newCall.title, slugsVus);
    }
    slugsVus.add(newCall.slug);
    return newCall.slug;
}

// maintenant : horloge injectable, pour des tests deterministes. Le pipeline
// ne l'utilise pas : la valeur par defaut est l'heure du passage.
export async function integrateCalls(newCalls, ranAbbreviations = null, revuesBloquees = [], maintenant = new Date()) {
    const now = maintenant;
    let oldCalls = await readData();
    newCalls = await clean(newCalls, oldCalls);

    const scrapersVides = detecterScrapersVides(newCalls, oldCalls, ranAbbreviations);
    for (const { abbreviation, avant, apres, motif } of scrapersVides) {
        const constat = motif === 'zero'
            ? `0 appel remonte, contre ${avant} appel(s) actif(s) au passage precedent`
            : `${apres} appel(s) remontes seulement, contre ${avant} actif(s) au passage precedent`;
        console.warn(`\n[ALERTE] ${abbreviation} : ${constat}.`);
        console.warn(`[ALERTE] Ses ${avant} appel(s) actif(s) sont conserves tels quels, aucun n'est bascule en inactif.`);
        console.warn(`[ALERTE] A verifier a la main : vrai retrait de l'editeur, ou echec silencieux du scraper ?\n`);
    }
    // Le pipeline continue : on gele ces appels, on ne bloque pas le passage.
    const abbreviationsGelees = new Set(scrapersVides.map(s => s.abbreviation));
    const cleBlocage = (abbreviation, issn) => `${abbreviation}|${issn}`;
    const bloquees = new Set(revuesBloquees.map(r => cleBlocage(r.abbreviation, r.issn)));

    // Un appel inchange se reconnait a son hash au sein de son propre scraper
    // seulement. Deux scrapers lisant la meme source produisent le meme hash
    // (constate le 2026-09-27 : vieux appels « isj » du fork amont et appels
    // Wiley d'Information Systems Journal) ; sans l'abbreviation dans la cle,
    // l'appel Wiley etait remplace par l'appel isj, que la boucle des anciens
    // reinjectait en plus -- un doublon de plus a chaque run.
    const cleHash = call => `${call.abbreviation}|${call.contentHash}`;
    const oldHashMap = new Map(oldCalls.map(call => [cleHash(call), call]));
    const oldSlugMap = new Map(oldCalls.map(call => [call.slug, call]));
    const newHashMap = new Map(newCalls.map(call => [cleHash(call), call]));
    const newSlugMap = new Map(newCalls.map(call => [call.slug, call]));

    // Tous les slugs deja pris, mis a jour au fil de la boucle des nouveaux :
    // sert uniquement a la reprise de slug ci-dessous (metaTitle generique),
    // pour ne pas retomber sur un slug deja utilise par un autre appel.
    const slugsVus = new Set(oldCalls.map(call => call.slug));

    let resultCalls = [];

    // Process new calls
    for (let newCall of newCalls) {
        if (oldHashMap.has(cleHash(newCall))) {
            // If hash exists, add existing call as is
            resultCalls.push({
                ...oldHashMap.get(cleHash(newCall)),
                active: true // Ensure it's marked as active
            });
        } else {
            // Enrich call with unstructured data parsing
            newCall = await parse(newCall);
            
            if (oldSlugMap.has(newCall.slug)) {
                // If slug exists but hash is different, update the existing call
                const ancien = oldSlugMap.get(newCall.slug);
                resultCalls.push({
                    ...ancien,
                    ...newCall,
                    // Date du dernier changement de contenu, lue par le sitemap
                    // (lastmodSitemap.mjs). pubDate reste la date d'ajout. Un
                    // hash "reset:" est une reextraction voulue en masse, pas un
                    // changement de la page : on ne date pas, et la valeur
                    // existante, s'il y en a une, est conservee par le spread.
                    ...(estReinitialisation(ancien) ? {} : { dateModification: now }),
                    active: true // Ensure it's marked as active
                });
            } else {
                // Completely new call
                newCall.slug = await resoudreSlugAppelNeuf(newCall, slugsVus);
                resultCalls.push({
                    ...newCall,
                    active: true, // Ensure new calls are marked as active
                    pubDate: now
                });
            }
        }
    }

    // Handle existing calls that are no longer present in new calls
    for (const oldCall of oldCalls) {
        if (ranAbbreviations && !ranAbbreviations.includes(oldCall.abbreviation)) {
            // Scraper de cet appel non lance ce run (--only) : on le laisse tel quel.
            resultCalls.push(oldCall);
            continue;
        }
        if (abbreviationsGelees.has(oldCall.abbreviation)) {
            // Scraper lance mais rentre bredouille alors qu'il etait fourni :
            // meme traitement, on preserve l'existant en attendant l'arbitrage.
            // Sur un gel pour cause de chute, une partie des appels est bien
            // remontee et a deja ete reprise par la boucle des nouveaux : sans
            // ce garde, on la reinjecterait ici en double. Le cas 'zero' n'est
            // pas concerne, ses deux maps sont vides pour cette abbreviation.
            if (newHashMap.has(cleHash(oldCall)) || newSlugMap.has(oldCall.slug)) continue;
            resultCalls.push(oldCall);
            continue;
        }
        const revu = newHashMap.has(cleHash(oldCall)) || newSlugMap.has(oldCall.slug);
        if (!revu && bloquees.has(cleBlocage(oldCall.abbreviation, oldCall.issn))) {
            // Revue non lue ce run : on preserve l'existant, sans periode de grace.
            resultCalls.push(oldCall);
            continue;
        }
        if (!revu) {
            // Call is not in new data, add it with active set to false
            resultCalls.push({
                ...oldCall,
                active: false,
                gracePeriod: oldCall.gracePeriod ? oldCall.gracePeriod : (new Date(new Date(now).setDate(now.getDate() + 30))).toISOString()
            });
        }
    }

    resultCalls = trierAppels(resultCalls);

    resultCalls = resultCalls.map(call => {
        if (call.active) {
            delete call.gracePeriod;
        }
        return call;
    });

    // Archivage par echeance depassee. Filet de securite pour les sources de
    // type archive permanente (RIPME, Decisions Marketing, Revue de
    // l'Entrepreneuriat), ou un appel ne disparait jamais et n'est donc jamais
    // rattrape par la logique de disparition ci-dessus. Les deux mecanismes
    // sont complementaires : celui-ci ne touche qu'aux appels dont l'echeance
    // de soumission est identifiee, l'autre couvre tous les autres cas.
    // S'applique volontairement a tous les appels, y compris ceux des scrapers
    // non lances ce run (--only) : une echeance passee ne depend pas de la source.
    // Pas de gracePeriod ici, l'appel est deja clos depuis un mois.
    resultCalls = resultCalls.map(call => {
        if (!call.active) return call;
        if (!echeanceDepassee(call, JOURS_APRES_ECHEANCE, now.getTime())) return call;
        if (estNouvelArchivage(oldSlugMap.get(call.slug))) {
            const jours = joursDepuisEcheance(call, now.getTime());
            console.log(`[diffChecker] ${call.slug} marque inactif (echeance depassee depuis ${jours} jours)`);
        }
        return { ...call, active: false };
    });

    await fs.writeFile("./www/_data/calls.json", JSON.stringify(resultCalls, null, 2), err => {
        if (err) {
            console.error(err);
        }
    });

    // Rendu a l'appelant : pageController en fait un resume visible sur la
    // page du run, et decide s'il faut faire echouer le passage. Les alertes
    // ne vivaient jusqu'ici que dans un console.warn noye dans le log.
    return scrapersVides;
}

async function readData() {
    try {
        const data = await fs.readFile("./www/_data/calls.json", { encoding: 'utf8' });
        return await JSON.parse(data);
    } catch (err) {
        console.log(err);
    }
}
