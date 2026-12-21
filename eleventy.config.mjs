import { existsSync, readdirSync, readFileSync } from "node:fs";

import { DateTime } from "luxon";

import { echeanceDepassee } from "./scrapers/echeance.mjs";
import { extraireDescription, resumerDescription, lienSourceOriginale, lienContactEditeurs } from "./scrapers/extrait.mjs";
import { trouverAppelConjoint } from "./scrapers/numerosConjoints.mjs";
import { execFileSync } from "node:child_process";
import { lastmodAppel, plusRecente, enIso, plafonner } from "./scrapers/lastmodSitemap.mjs";
import { descriptionMetaRevue, revuesVoisines } from "./scrapers/ficheRevue.mjs";
import { titreMetaAppel, descriptionMetaAppel } from "./scrapers/metaAppel.mjs";

// Flux RSS par tag reellement disponibles. Ces fichiers sont ecrits par
// scrapers/feedgen.mjs dans www/tag/ et recopies en passthrough : le build ne
// les genere pas et ne peut donc pas les supposer presents. Deux raisons de
// verifier plutot que de supposer. D'abord feedgen slugifie avec le paquet
// slugify quand le permalink des pages tag passe par le filtre slug d'Eleventy,
// et les deux ne s'accordent pas partout ("ms/or" -> msor contre ms-or,
// "cross-border m&a" -> cross-border-manda contre cross-border-m-and-a,
// "industry 4.0" -> industry-40 contre industry-4-0). Ensuite www/tag/ date du
// dernier passage du scraper, pas du build en cours : un tag apparu depuis n'a
// pas encore de flux. Dans les deux cas l'icone RSS menait a un 404.
// Flux RSS par revue : meme limite que pour les tags. feedgen.mjs nomme chaque
// fichier d'apres le libelle de revue scrape (slugify), pas d'apres le slug de
// journals.json, et ne l'ecrit que pour une revue qui a deja eu un appel. Sur les
// 885 revues, 299 ont un flux a leur slug ; un lien vers les autres menerait a un
// 404. La fiche revue ne propose donc le flux de la revue que s'il existe, et
// retombe sinon sur le flux global.
const dossierFluxRevues = new URL("./www/journal/", import.meta.url);
const fluxRevuesDisponibles = new Set(
    existsSync(dossierFluxRevues)
        ? readdirSync(dossierFluxRevues)
            .filter((f) => f.endsWith(".xml"))
            .map((f) => f.slice(0, -".xml".length))
        : []
);

const dossierFluxTags = new URL("./www/tag/", import.meta.url);
const fluxTagsDisponibles = new Set(
    existsSync(dossierFluxTags)
        ? readdirSync(dossierFluxTags)
            .filter((f) => f.endsWith(".xml"))
            .map((f) => f.slice(0, -".xml".length))
        : []
);

// Les 17 disciplines du classement FNEGE. Table editoriale : elle porte le nom
// d'affichage et le slug de la route /discipline/, que journals.json ne fournit
// pas (son champ discipline est un libelle brut, parfois sans apostrophe --
// "Systemes d information"). La jointure se fait donc toujours sur le code.
const disciplines = JSON.parse(
    readFileSync(new URL("./www/_data/disciplines.json", import.meta.url), "utf8")
);
const disciplineDuCode = (code) => disciplines.find((d) => d.code === code) || null;

// Marge apres l'echeance avant de masquer un appel : couvre les decalages de
// fuseau horaire et les prolongations que la source n'a pas encore publiees.
const TOLERANCE_ECHEANCE_JOURS = 7;

// Un appel est affiche s'il est actif (ou encore dans son delai de grace)
// ET si son echeance de soumission n'est pas passee. Le drapeau active seul
// ne suffit pas : sur les sources de type archive permanente, un appel ne
// disparait jamais et resterait affiche comme courant indefiniment.
// Un appel sans echeance identifiee reste juge sur active seul (cf echeance.mjs).
const appelAffichable = (call) =>
    (call.active || Date.now() < new Date(call.gracePeriod)) &&
    !echeanceDepassee(call, TOLERANCE_ECHEANCE_JOURS);

// Echeance de soumission du manuscrit complet, en chaine ISO, ou null.
// Meme regle que echeanceSoumission dans scrapers/echeance.mjs, qui rend la
// meme date en ms epoch : seules les dates portant le drapeau comptent, et
// parmi elles la plus tardive (prolongations, doublons du modele).
//
// Aucun repli sur dates[dates.length - 1] : un appel dont le modele n'a
// identifie aucune date de soumission est un appel sans echeance connue, pas
// un appel qui expire a sa derniere date connue -- laquelle est souvent une
// notification d'acceptation, une ouverture de fenetre de soumission ou une
// date de publication. Ce repli faisait diverger les deux fonctions homonymes
// et posait un expires JSON-LD que la page elle-meme contredisait.
const echeancePrincipaleDe = (dates) => {
    if (!Array.isArray(dates)) return null;
    let retenue = null;
    let retenueMs = null;
    for (const d of dates) {
        if (!d || !d.is_full_paper_submission_deadline || !d.date) continue;
        const t = Date.parse(d.date);
        if (Number.isNaN(t)) continue;
        if (retenueMs === null || t > retenueMs) {
            retenueMs = t;
            retenue = d;
        }
    }
    return retenue;
};
const echeanceSoumission = (dates) => {
    const retenue = echeancePrincipaleDe(dates);
    return retenue ? retenue.date : null;
};

export default async function (eleventyConfig) {

    // --- kerostig : jointure appels <-> revue par ISSN ---
    const appelsLiesALaRevue = (allCalls, revue, garder) => {
        if (!allCalls || !revue) return [];
        const norm = (v) => (v || "").toString().replace(/[^0-9Xx]/g, "").toUpperCase();
        const cibles = new Set([norm(revue.eissn), norm(revue.pissn), norm(revue.issn_cle)].filter(Boolean));
        return allCalls.filter((call) => {
            if (!garder(call)) return false;
            const issnAppel = norm(call.issn);
            return issnAppel && cibles.has(issnAppel);
        });
    };
    eleventyConfig.addFilter("appelsDeLaRevue", function (allCalls, revue) {
        return appelsLiesALaRevue(allCalls, revue, appelAffichable);
    });

    // Appels clos de la revue : ceux que appelAffichable ecarte, donc que ni
    // l'accueil, ni les tags, ni la liste des appels ouverts ne montrent. Les plus
    // recents d'abord ; un appel sans echeance exploitable ferme la liste.
    eleventyConfig.addFilter("appelsArchivesDeLaRevue", function (allCalls, revue) {
        const ts = (call) => {
            const t = Date.parse(echeanceSoumission(call.dates) || "");
            return Number.isNaN(t) ? -Infinity : t;
        };
        return appelsLiesALaRevue(allCalls, revue, (call) => !appelAffichable(call))
            .sort((a, b) => ts(b) - ts(a));
    });

    // L'entree de date qui fait foi comme echeance de soumission. La plus
    // tardive des dates flaguees, jamais la premiere : quand le modele en
    // extrait plusieurs (prolongation annoncee, doublon), la premiere est
    // souvent deja passee. La carte annoncait alors une echeance depassee et
    // se comptait comme cloturee cote client, pendant que le serveur tenait
    // l'appel pour ouvert sur la base de la plus tardive.
    eleventyConfig.addFilter("echeancePrincipale", echeancePrincipaleDe);

    // Recherche de revue par nom de journal (fallback quand l'ISSN n'est pas encore sur l'appel)
    const trouverRevueParNom = (journals, journalName) => {
        if (!journals || !journalName) return null;
        const nom = journalName.trim().toLowerCase();
        for (const revue of Object.values(journals)) {
            if ((revue.titre || "").toLowerCase() === nom) return revue;
            if ((revue.titre_fnege || "").toLowerCase() === nom) return revue;
        }
        return null;
    };
    eleventyConfig.addFilter("revueParNom", trouverRevueParNom);

    // Jointure appel -> revue : par ISSN (clé directe de journals.json), avec repli sur le nom
    const trouverRevueDeLAppel = (journals, call) => {
        if (!journals || !call) return null;
        if (call.issn && journals[call.issn]) return journals[call.issn];
        return trouverRevueParNom(journals, call.journal);
    };
    eleventyConfig.addFilter("revueDeLAppel", trouverRevueDeLAppel);

    // Numero special conjoint : calcule au build (meme URL, meme texte, ISSN
    // different), jamais stocke sur l'appel -- cf scrapers/numerosConjoints.mjs.
    eleventyConfig.addFilter("appelConjoint", trouverAppelConjoint);

    // --- kerostig : pages hub par discipline FNEGE ---------------------------
    // Ces deux filtres alimentent /discipline/:slug. La discipline d'un appel
    // n'est jamais lue dans ses tags (extraits par le modele, systeme distinct) :
    // elle vient de la revue, atteinte par ISSN, qui porte le code FNEGE.

    eleventyConfig.addFilter("disciplineDuCode", disciplineDuCode);

    // Rangs a afficher/filtrer pour une revue : normalement un seul (son
    // rang_fnege_2025), sauf les rares revues en conflit FNEGE (deux lignes du
    // classement, deux rangs distincts) ou rangs_fnege_2025 porte les deux -
    // voir enrichissement/corrections-issn.json (fusions_connues) et
    // enrichissement/appliquer-conflits-rang.mjs, qui alimente ce champ.
    const rangsDeLaRevue = (revue) => {
        if (!revue) return [];
        return revue.rangs_fnege_2025 && revue.rangs_fnege_2025.length
            ? revue.rangs_fnege_2025
            : [revue.rang_fnege_2025];
    };
    eleventyConfig.addFilter("rangsFnege", rangsDeLaRevue);

    // Ordre du classement, pas ordre alphabetique : "1*" precede "1", qui precede
    // "2". Un rang inconnu ferme la liste plutot que de la ouvrir.
    const ORDRE_RANG_FNEGE = ["1*", "1", "2", "3", "4"];
    const positionRang = (rang) => {
        const i = ORDRE_RANG_FNEGE.indexOf(rang);
        return i === -1 ? ORDRE_RANG_FNEGE.length : i;
    };

    const revuesDeLaDiscipline = (journals, code) => {
        if (!journals || !code) return [];
        return Object.values(journals)
            .filter((revue) => revue.discipline_code === code)
            .sort((a, b) => {
                const ecart = positionRang(a.rang_fnege_2025) - positionRang(b.rang_fnege_2025);
                if (ecart !== 0) return ecart;
                // localeCompare fr : sans lui les titres accentues partiraient apres le Z.
                return (a.titre || "").localeCompare(b.titre || "", "fr", { sensitivity: "base" });
            });
    };
    eleventyConfig.addFilter("revuesDeLaDiscipline", revuesDeLaDiscipline);

    // Revues voisines d'une revue dans sa discipline, pour la fiche revue
    // (cf scrapers/ficheRevue.mjs).
    eleventyConfig.addFilter("revuesVoisines", function (journals, revue) {
        if (!revue) return [];
        return revuesVoisines(revuesDeLaDiscipline(journals, revue.discipline_code), revue.slug);
    });

    // Description d'une fiche revue : la revue, sa discipline, son rang, son
    // acces, son depot HAL et le nombre d'appels ouverts, chacun omis si la
    // donnee manque.
    eleventyConfig.addFilter("descriptionMetaRevue", function (revue, allCalls) {
        const disc = disciplineDuCode(revue.discipline_code);
        const ao = revue.acces_ouvert || {};
        const aa = revue.auto_archivage || {};
        return descriptionMetaRevue({
            titre: revue.titre,
            discipline: (disc && disc.nom) || revue.discipline || null,
            // Meme regle que le filtre rangsFnege : un seul rang, deux pour une
            // revue en conflit dans le classement.
            rangs: revue.rangs_fnege_2025 && revue.rangs_fnege_2025.length
                ? revue.rangs_fnege_2025
                : [revue.rang_fnege_2025],
            dansDoaj: typeof ao.dans_doaj === "boolean" ? ao.dans_doaj : null,
            apc: ao.apc || null,
            depotHal: aa.found && typeof aa.depot_hal_possible === "boolean" ? aa.depot_hal_possible : null,
            nbAppelsOuverts: appelsLiesALaRevue(allCalls, revue, appelAffichable).length,
            nbAppelsArchives: appelsLiesALaRevue(allCalls, revue, (call) => !appelAffichable(call)).length,
        });
    });

    eleventyConfig.addFilter("appelsDeLaDiscipline", function (allCalls, journals, code) {
        if (!allCalls || !journals || !code) return [];
        return allCalls
            .filter((call) => {
                if (!appelAffichable(call)) return false;
                const revue = trouverRevueDeLAppel(journals, call);
                return revue ? revue.discipline_code === code : false;
            })
            .sort((a, b) => {
                // Echeance la plus proche d'abord ; les appels sans date exploitable
                // ferment la liste au lieu de se disperser au hasard (NaN).
                const ta = Date.parse(echeanceSoumission(a.dates) || "");
                const tb = Date.parse(echeanceSoumission(b.dates) || "");
                const va = isNaN(ta) ? Infinity : ta;
                const vb = isNaN(tb) ? Infinity : tb;
                if (va === vb) return 0;
                return va - vb;
            });
    });

    // Appels clos d'une discipline, les plus recents d'abord (echeance de
    // soumission decroissante). Meme jointure que appelsDeLaDiscipline, par la
    // revue (ISSN -> code FNEGE), et meme critere de cloture que la fiche revue
    // (appelsArchivesDeLaRevue) : un appel est archive quand appelAffichable
    // dit non. Renvoie {total, appels} ; appels est tronque a `limite`, le total
    // sert a dire combien d'appels la liste ne montre pas. Chaque entree porte
    // la revue, pour que la ligne dise de quelle revue vient l'appel.
    eleventyConfig.addFilter("appelsArchivesDeLaDiscipline", function (allCalls, journals, code, limite = 20) {
        if (!allCalls || !journals || !code) return { total: 0, appels: [] };
        const ts = (call) => {
            const t = Date.parse(echeanceSoumission(call.dates) || "");
            return Number.isNaN(t) ? -Infinity : t;
        };
        const clos = allCalls
            .filter((call) => !appelAffichable(call))
            .map((call) => ({ call, revue: trouverRevueDeLAppel(journals, call) }))
            .filter(({ revue }) => revue && revue.discipline_code === code)
            .sort((a, b) => ts(b.call) - ts(a.call));
        return { total: clos.length, appels: clos.slice(0, limite) };
    });
    // --- fin pages discipline -------------------------------------------------

    // Revues effectivement couvertes par un scraper actif (scrapers/journals/*.mjs).
    // Correspondance directe entre editeur et scraper : Elsevier, Wiley, SAGE,
    // Taylor & Francis, Emerald, Springer (3 libelles pour le meme editeur cote
    // OpenAlex), INFORMS, Academy of Management. Routledge (marque du groupe
    // Taylor & Francis) est inclus a part : le hub authorservices.taylorandfrancis.com
    // interroge par nom de revue, pas par editeur, donc les revues Routledge y sont
    // atteignables au meme titre que les revues Taylor & Francis (verifie manuellement :
    // 4 des 8 revues Routledge du perimetre y avaient un appel actif au moment du controle).
    const EDITEURS_COUVERTS = new Set([
        "Elsevier BV",
        "Wiley",
        "SAGE Publishing",
        "Taylor & Francis",
        "Routledge",
        "Emerald Publishing Limited",
        "Springer Science+Business Media",
        "Springer Nature",
        "Springer Nature (Netherlands)",
        "Institute for Operations Research and the Management Sciences",
        "Academy of Management",
    ]);

    // Revues francophones couvertes par un scraper dedie a la revue (pas a
    // l'editeur, cf ojsFrScraper.mjs / miScraper.mjs / rfgScraper.mjs /
    // riirScraper.mjs / gmpScraper.mjs / agrhScraper.mjs / afcScraper.mjs) :
    // M@n@gement, Management international et SIM n'ont pas d'editeur
    // renseigne dans journals.json, et Revue francaise de gestion est certes
    // la seule revue Lavoisier du perimetre actuel, mais son scraper cible
    // sa page precisement -- pas un hub Lavoisier. Ne pas ajouter "Lavoisier
    // publishing" a EDITEURS_COUVERTS, qui couvrirait a tort toute future
    // revue Lavoisier ajoutee au perimetre sans scraper dedie. Meme logique
    // pour Relations industrielles (editeur "Érudit") et GRH (editeur
    // "De Boeck") : le scraper cible leur site propre, pas un hub editeur.
    const ISSN_COUVERTS = new Set([
        "1286-4692", // M@n@gement
        "2271-7188", // Systèmes d'information & management
        "1918-9222", // Management international
        "1777-5663", // Revue française de gestion
        "1703-8138", // Relations industrielles
        "2116-8865", // Gestion et management public
        "2295-9149", // GRH (@GRH)
        "2313-514X", // Comptabilité - Contrôle - Audit
        "2261-5512", // Finance Contrôle Stratégie (ojsFrScraper, OpenEdition)
        "1918-9699", // Revue internationale P.M.E. (ojsFrScraper, OJS autonome)
        "2269-8469", // Décisions Marketing (dmScraper, site de l'AFM)
        "1630-7542", // Revue de l'Entrepreneuriat (reScraper, API WordPress de l'AEI)

        // Cambridge (cupScraper) : les 7 revues Cambridge du périmètre sont
        // couvertes, mais "Cambridge University Press" n'est volontairement pas
        // ajouté à EDITEURS_COUVERTS -- le scraper porte une liste de slugs en
        // dur (le slug CUP ne se déduit pas du nom FNEGE), donc une future revue
        // Cambridge ajoutée au périmètre serait comptée sans être scrapée.
        "1756-6916", // Journal of Financial and Quantitative Analysis
        "2153-3326", // Business Ethics Quarterly
        "2044-768X", // The Business History Review
        "1783-1350", // Astin Bulletin
        "1467-2235", // Enterprise & Society
        "1930-2975", // Judgment and Decision Making
        "1740-8784", // Management and Organization Review

        // Oxford (oupScraper) : 1 seule des 13 revues Oxford du périmètre.
        // academic.oup.com répond 403 sur toutes ses pages d'appels, y compris
        // en local, donc aucune revue qui y est hébergée n'est couverte -- ne pas
        // les recompter ici sans avoir rouvert une voie d'accès. Review of
        // Finance fait exception : ses appels sont publiés sur revfin.org, hors
        // academic.oup.com.
        "1573-692X", // Review of Finance (revfin.org, ex-European Finance Review)

        // American Accounting Association (aaaScraper) : les 6 revues AAA du
        // périmètre sont couvertes par le hub aaahq.org/Research/Calls-for-Submissions.
        // "American Accounting Association" n'est volontairement pas ajouté à
        // EDITEURS_COUVERTS -- le hub mélange les appels de toutes les revues AAA
        // (dont plusieurs hors périmètre) et le scraper filtre sur une liste de
        // 6 noms en dur, donc une future revue AAA ajoutée au périmètre serait
        // comptée sans être scrapée.
        "1558-7967", // The Accounting Review
        "1558-7975", // Accounting Horizons
        "1558-7991", // Auditing: A Journal of Practice & Theory
        "1558-8009", // Behavioral Research in Accounting
        "1558-8025", // Journal of International Accounting Research
        "1558-8033", // Journal of Management Accounting Research

        // American Psychological Association (apaScraper) : 4 des revues APA du
        // périmètre, chacune via sa page /pubs/journals/{slug}/calls-for-papers.
        // "American Psychological Association" n'est volontairement pas ajouté à
        // EDITEURS_COUVERTS -- le scraper porte une liste de slugs APA en dur (un
        // code à 3 lettres indéduisible du nom FNEGE), donc une future revue APA
        // ajoutée au périmètre serait comptée sans être scrapée.
        "1939-1854", // Journal of Applied Psychology
        "1939-1307", // Journal of Occupational Health Psychology
        "1939-1315", // Journal of Personality and Social Psychology
        "1930-7802", // Group Dynamics: Theory, Research and Practice
    ]);
    eleventyConfig.addFilter("revuesCouvertesParScraper", function (journals) {
        if (!journals) return [];
        return Object.values(journals).filter((revue) =>
            EDITEURS_COUVERTS.has((revue.editeur || "").trim()) || ISSN_COUVERTS.has((revue.issn_cle || "").trim())
        );
    });

    // Revues francophones : derivees du champ `francophone` de journals.json,
    // pose par enrichissement/marquer-francophones.mjs depuis le marqueur Fr du
    // classement FNEGE. Sert au filtre "Revues francophones" de la barre
    // laterale -- la liste d'ISSN est transmise au template pour un filtrage
    // cote client (Alpine.js), cf data-issn sur chaque carte dans
    // call-card.html.
    //
    // C'etait auparavant une liste de 19 ISSN tenue a la main ici. Elle ne
    // couvrait aucune revue de rang 4 et divergeait du classement dans les deux
    // sens. Un filtre plutot qu'une donnee globale, pour la meme raison que
    // revuesCouvertesParScraper : une donnee globale ne lit pas proprement une
    // autre donnee, alors qu'un filtre recoit journals de la cascade et reste
    // juste sous --serve.
    eleventyConfig.addFilter("issnRevuesFrancophones", function (journals) {
        if (!journals) return [];
        return Object.values(journals)
            .filter((revue) => revue.francophone && revue.issn_cle)
            .map((revue) => revue.issn_cle);
    });

    // Serialisation JSON pour injecter des donnees Eleventy dans un bloc
    // x-data Alpine.js cote client (ex. issnRevuesFrancophones ci-dessus).
    eleventyConfig.addFilter("json", function (value) {
        return JSON.stringify(value);
    });

    // --- Donnees structurees schema.org -------------------------------------
    // Les blocs JSON-LD sont assembles ici, en JavaScript, et non a coups de
    // virgules conditionnelles dans un gabarit : c'est ce montage manuel qui
    // produisait du JSON invalide des qu'un tableau etait vide ou qu'un texte
    // scrape contenait un guillemet.

    const AUDIENCE_KEROSTIG = "Sciences de gestion et management";

    const racine = (meta) => (meta && meta.url ? String(meta.url) : "").replace(/\/+$/, "");

    // Serialisation pour un bloc <script type="application/ld+json">.
    // JSON.stringify echappe le contenu ; on neutralise ensuite < > & pour
    // qu'aucune chaine scrapee ne puisse fermer le script, et pour que
    // l'auto-echappement de Nunjucks n'ait plus rien a transformer (les
    // gabarits appliquent | safe apres ce filtre).
    eleventyConfig.addFilter("jsonld", function (value) {
        return JSON.stringify(value ?? "", null, 2)
            .replace(/</g, "\\u003c")
            .replace(/>/g, "\\u003e")
            .replace(/&/g, "\\u0026");
    });

    // Graphe d'une fiche appel : fil d'Ariane + l'appel + une entree par echeance.
    eleventyConfig.addFilter("schemaAppel", function (call, revue, meta) {
        if (!call) return {};
        const base = racine(meta);
        const urlAppel = `${base}/call/${call.slug}/`;
        const titre = call.title || call.metaTitle || "";
        const nomRevue = (revue && revue.titre) || call.journal || "";
        const dates = (Array.isArray(call.dates) ? call.dates : []).filter((d) => d && d.date);

        // Le niveau revue n'est pose que si la fiche revue existe vraiment :
        // le slug vient de journals.json, jamais du nom de revue scrape.
        const fil = [{ "@type": "ListItem", position: 1, name: (meta && meta.name) || "", item: `${base}/` }];
        if (revue && revue.slug) {
            fil.push({ "@type": "ListItem", position: fil.length + 1, name: nomRevue, item: `${base}/journal/${revue.slug}/` });
        }
        fil.push({ "@type": "ListItem", position: fil.length + 1, name: titre, item: urlAppel });

        const evenements = dates.map((d, i) => ({
            "@type": "Event",
            "@id": `${urlAppel}#event${i + 1}`,
            name: d.description || "Échéance",
            startDate: d.date,
            eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode",
            eventStatus: "https://schema.org/EventScheduled",
            about: { "@id": `${urlAppel}#cfp` },
        }));

        const appel = {
            "@type": "CreativeWork",
            "@id": `${urlAppel}#cfp`,
            mainEntityOfPage: urlAppel,
            name: `Appel à publications : ${titre}`,
            headline: titre,
            url: urlAppel,
            // Le texte de l'appel (titre, description, sujets) est repris tel
            // quel de l'editeur, donc en anglais, meme si la page est en francais.
            inLanguage: "en",
            audience: { "@type": "Audience", audienceType: AUDIENCE_KEROSTIG },
        };

        // Extrait borne et non premier paragraphe entier : ce champ part dans
        // les resultats des moteurs, un pave de 2 000 caracteres repris de
        // l'editeur y serait la republication la plus visible du site.
        const resume = resumerDescription(call.description);
        if (resume) appel.description = resume;
        if (call.url) appel.sameAs = call.url;
        if (nomRevue) appel.alternateName = `Numéro spécial - ${nomRevue}`;
        if (Array.isArray(call.tags) && call.tags.length) appel.keywords = call.tags;
        // Champs reels de calls.json : pubDate (camelCase) et le tableau dates.
        if (call.pubDate) {
            appel.datePublished = call.pubDate;
            appel.dateModified = call.pubDate;
        }
        const echeance = echeanceSoumission(dates);
        if (echeance) appel.expires = echeance;
        if (nomRevue) {
            appel.publisher = { "@type": "Organization", name: nomRevue };
            appel.isPartOf = revue && revue.slug
                ? { "@id": `${base}/journal/${revue.slug}/#periodical` }
                : { "@type": "Periodical", name: nomRevue };
        }
        const editeurs = (call.editors || []).filter((e) => e && e.name);
        if (editeurs.length) {
            appel.editor = editeurs.map((e) => ({ "@type": "Person", name: e.name }));
        }
        if (call.url) {
            appel.potentialAction = {
                "@type": "ApplyAction",
                name: "Soumettre un manuscrit",
                target: {
                    "@type": "EntryPoint",
                    urlTemplate: call.url,
                    actionPlatform: [
                        "https://schema.org/DesktopWebPlatform",
                        "https://schema.org/MobileWebPlatform",
                    ],
                },
            };
        }
        if (evenements.length) appel.subjectOf = evenements.map((e) => ({ "@id": e["@id"] }));

        return {
            "@context": "https://schema.org",
            "@graph": [{ "@type": "BreadcrumbList", itemListElement: fil }, appel, ...evenements],
        };
    });

    // Graphe d'une fiche revue : fil d'Ariane + la revue en Periodical de plein droit.
    eleventyConfig.addFilter("schemaRevue", function (revue, meta) {
        if (!revue) return {};
        const base = racine(meta);
        const urlRevue = `${base}/journal/${revue.slug}/`;

        // Nom propre de la discipline, a preferer partout au champ revue.discipline,
        // libelle brut de journals.json parfois ampute de son apostrophe
        // ("Systemes d information"). Repli sur le brut si le code est inconnu.
        const disc = disciplineDuCode(revue.discipline_code);
        const nomDiscipline = disc ? disc.nom : revue.discipline;

        const periodique = {
            "@type": "Periodical",
            "@id": `${urlRevue}#periodical`,
            name: revue.titre,
            url: urlRevue,
        };
        const issns = [revue.pissn, revue.eissn].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i);
        if (issns.length) periodique.issn = issns;
        if (revue.editeur) periodique.publisher = { "@type": "Organization", name: revue.editeur };
        if (nomDiscipline) periodique.genre = nomDiscipline;
        // Seule la presence au DOAJ etablit l'acces ouvert. Ni valeur par defaut
        // ni « false » : une revue absente du DOAJ peut etre hybride.
        if (revue.acces_ouvert && revue.acces_ouvert.dans_doaj === true) periodique.isAccessibleForFree = true;
        if (revue.metriques && Array.isArray(revue.metriques.thematiques) && revue.metriques.thematiques.length) {
            periodique.about = revue.metriques.thematiques.map((t) => ({ "@type": "Thing", name: t }));
        }

        // Le niveau discipline n'est pose que si le code FNEGE de la revue
        // correspond a une page /discipline/ reellement generee.
        const fil = [{ "@type": "ListItem", position: 1, name: (meta && meta.name) || "", item: `${base}/` }];
        if (disc) {
            fil.push({ "@type": "ListItem", position: fil.length + 1, name: disc.nom, item: `${base}/discipline/${disc.slug}/` });
        }
        fil.push({ "@type": "ListItem", position: fil.length + 1, name: revue.titre, item: urlRevue });

        return {
            "@context": "https://schema.org",
            "@graph": [{ "@type": "BreadcrumbList", itemListElement: fil }, periodique],
        };
    });

    // Fil d'Ariane d'une page hub discipline : Accueil > Discipline.
    eleventyConfig.addFilter("schemaDiscipline", function (discipline, meta) {
        if (!discipline) return {};
        const base = racine(meta);
        const fil = [
            { "@type": "ListItem", position: 1, name: (meta && meta.name) || "", item: `${base}/` },
            { "@type": "ListItem", position: 2, name: discipline.nom, item: `${base}/discipline/${discipline.slug}/` },
        ];
        return {
            "@context": "https://schema.org",
            "@graph": [{ "@type": "BreadcrumbList", itemListElement: fil }],
        };
    });
    // --- fin donnees structurees ---------------------------------------------

    // Compteur d'appels ouverts. Ce n'est PAS appelAffichable : celui-la decide
    // ce qui est rendu dans la page, avec 7 jours de tolerance apres l'echeance,
    // et laisse donc entrer dans le DOM quelques appels que le lecteur voit
    // barres. Le compteur, lui, annonce les appels ouverts au sens strict --
    // echeance non passee, ou pas d'echeance connue -- exactement le critere que
    // is_closed() rejoue cote client dans main.html. Sans cet alignement, le
    // chiffre du bandeau sautait des qu'Alpine s'initialisait.
    const appelOuvert = (call) => appelAffichable(call) && !echeanceDepassee(call, 0);
    eleventyConfig.addFilter("compterAppelsActifs", function (calls) {
        if (!calls) return 0;
        return calls.filter(appelOuvert).length;
    });

    // Flux public /data/open-calls.json. Volontairement pauvre : sept champs qui
    // identifient l'appel et menent a sa source -- la sienne chez l'editeur, et
    // sa fiche ici. Presque aucune donnee enrichie de la revue n'y passe : ni
    // rang FNEGE, ni discipline, ni APC, ni politique d'auto-archivage, ni
    // metriques OpenAlex. Le rang FNEGE surtout : un flux JSON de toutes les
    // revues ouvertes avec leur rang serait la liste integrale telechargeable
    // que le projet s'interdit de republier. Cette exclusion a ete reexaminee
    // le 2026-08-29 et maintenue.
    //
    // Seule exception : in_doaj et open_access_openalex, deux booleens deja
    // publics chez DOAJ et OpenAlex, que le flux se contente de relayer. null --
    // et non false -- quand la jointure ISSN echoue : valeur absente explicite.
    //
    // Le critere est appelOuvert (tolerance zero), pas appelAffichable : les
    // pages du site laissent entrer sept jours d'appels echus pour couvrir les
    // fuseaux et les prolongations tardives, et le lecteur les voit barres. Un
    // consommateur du flux, lui, n'a pas ce signal visuel -- un fichier nomme
    // open-calls ne doit contenir que des appels ouverts au sens strict.
    //
    // Le montage se fait ici, en JavaScript, et non dans le gabarit : c'est la
    // meme raison que pour les blocs JSON-LD plus haut. Un titre scrape contenant
    // un guillemet ou un tableau vide suffit a produire du JSON invalide des que
    // les virgules sont posees a la main.
    eleventyConfig.addFilter("fluxAppelsOuverts", function (calls, journals, meta) {
        const base = racine(meta);
        const appels = (calls || [])
            .filter(appelOuvert)
            .map((call) => {
                const revue = trouverRevueDeLAppel(journals, call);
                const oa = revue && revue.acces_ouvert;
                return {
                    title: call.title || call.metaTitle || null,
                    url: call.url || null,
                    // Fiche de l'appel ici. Meme forme que le permalink de
                    // call-pages.njk, barre finale comprise : un consommateur
                    // qui recolle les URLs a la main se trompe de forme et
                    // recolte une redirection a chaque appel.
                    kerostig_url: call.slug ? `${base}/call/${call.slug}/` : null,
                    // null quand le modele n'a extrait aucune date de soumission :
                    // valeur absente explicite, jamais une echeance deduite d'une
                    // autre date de l'appel (notification, publication).
                    deadline: echeanceSoumission(call.dates),
                    // Nom d'affichage de journals.json, jamais le texte brut
                    // scrape ; call.journal ne sert que si la jointure echoue.
                    journal: (revue && revue.titre) || call.journal || null,
                    issn: call.issn || (revue && revue.issn_cle) || null,
                    // Deux champs au lieu de l'ancien open_access, qui melait deux
                    // sources : in_doaj est le seul fait etabli (true / false, null
                    // sans revue jointe). open_access_openalex ne parle que des
                    // revues hors DOAJ : true quand OpenAlex signale un acces ouvert
                    // (non verifie), false quand il ne le signale pas, null pour une
                    // revue du DOAJ ou sans donnee. « false » n'est pas « sur
                    // abonnement ».
                    in_doaj: oa && typeof oa.dans_doaj === "boolean" ? oa.dans_doaj : null,
                    open_access_openalex: oa && oa.dans_doaj === false && typeof oa.est_oa === "boolean" ? oa.est_oa : null,
                };
            })
            .sort((a, b) => {
                // Echeance la plus proche d'abord, les appels sans date en fin
                // de liste plutot que disperses au hasard (NaN).
                const ta = Date.parse(a.deadline || "");
                const tb = Date.parse(b.deadline || "");
                const va = isNaN(ta) ? Infinity : ta;
                const vb = isNaN(tb) ? Infinity : tb;
                return va === vb ? 0 : va - vb;
            });

        // Le flux partait sans dire d'ou venaient ses donnees ni a quelles
        // conditions les reutiliser : un consommateur machine n'a ni /about ni
        // /mentions-legales sous les yeux, l'attribution doit voyager avec le fichier.
        // Meme partage que le copyright du flux RSS (scrapers/feedgen.mjs) :
        // les notices sont de kerostig, le texte des appels ne l'est pas.
        // Millesime calcule et non fige, pour la meme raison que la-bas.
        return {
            generated: new Date().toISOString(),
            source: base,
            licence: `Notices kerostig © ${new Date().getFullYear()}. Le texte des appels appartient à leurs éditeurs.`,
            count: appels.length,
            calls: appels,
        };
    });

    // Extrait borne du texte d'un appel, cf scrapers/extrait.mjs. Rend
    // { paragraphes, tronque } : le gabarit doit afficher le renvoi vers
    // l'editeur des que tronque est vrai, sans quoi l'extrait se lit comme
    // un texte complet.
    eleventyConfig.addFilter("extraitDescription", function (description) {
        return extraireDescription(description && description.paragraphs);
    });

    // URL de l'appel chez son editeur, null quand elle est inexploitable
    // (chaine vide, mailto:). Meme garde que le lien « Source » des cartes.
    eleventyConfig.addFilter("lienSource", function (call) {
        return lienSourceOriginale(call);
    });

    // Adresse de contact quand l'editeur n'a diffuse qu'un courriel. Exclusif
    // de lienSource : le gabarit enchaine les deux et n'affiche rien si les
    // deux sont nuls.
    eleventyConfig.addFilter("lienContact", function (call) {
        return lienContactEditeurs(call);
    });
    // --- fin kerostig ---

    eleventyConfig.addFilter("fluxTagExiste", (slugTag) => fluxTagsDisponibles.has(slugTag));
    eleventyConfig.addFilter("fluxRevueExiste", (slugRevue) => fluxRevuesDisponibles.has(slugRevue));

    // Ordre alphabetique des organisations du pied de page (cf soutiens.njk) :
    // localeCompare fr, sans quoi un nom accentue partirait apres le Z.
    eleventyConfig.addFilter("trierParNom", function (liste) {
        return [...(liste || [])].sort((a, b) =>
            (a.nom || "").localeCompare(b.nom || "", "fr", { sensitivity: "base" }));
    });

    eleventyConfig.addFilter("urlEncode", function (str) {
        return encodeURIComponent(str);
    });

    eleventyConfig.addFilter("relativeTime", function (timestamp) {
        const dateTime = DateTime.fromISO(timestamp);
        return dateTime.toRelative();
    });

    eleventyConfig.addFilter("addDay", function (timestamp) {
        const dateTime = DateTime.fromISO(timestamp);
        return dateTime.plus({ days: 1 }).toISODate();
    });

    eleventyConfig.addFilter("dateOnly", function (timestamp) {
        const dateTime = DateTime.fromISO(timestamp);
        return dateTime.setLocale('fr').toLocaleString(DateTime.DATE_FULL);
    });

    // toISODate() rend null des que la chaine n'est pas analysable. Les dates
    // viennent de l'extraction par le modele : une seule valeur aberrante ("TBD",
    // "2026-13-01", un mois ecrit en lettres) ne doit pas faire tomber tout le
    // build sur une TypeError. Ces deux filtres rendent donc null, ce que Nunjucks
    // ecrit comme une chaine vide : le lien d'agenda est vide, la page passe.
    eleventyConfig.addFilter("googleCalendarDate", function (timestamp) {
        const jour = DateTime.fromISO(timestamp).toISODate();
        return jour ? jour.replace(/-/g, '') : null;
    });

    eleventyConfig.addFilter("outlookCalendarDate", function (timestamp) {
        // Outlook expects the date in 2016-02-29T19:00:00 format
        const jour = DateTime.fromISO(timestamp).toISODate();
        return jour ? jour + 'T00:00:00' : null;
    });

    eleventyConfig.addFilter("isInPast", function (timestamp) {
        const dateTime = DateTime.fromISO(timestamp);
        const today = DateTime.now();
        return dateTime < today;
    });

    eleventyConfig.addFilter("isActiveCall", function (calls) {
        return calls.filter(appelAffichable);
    });

    // Plus grande valeur d'un champ numerique dans une liste d'objets : sert a
    // mettre a l'echelle le graphique d'evolution de la fiche revue (Nunjucks ne
    // laisse pas un set dans une boucle sortir de celle-ci).
    eleventyConfig.addFilter("maximumDe", function (liste, champ) {
        return (liste || []).reduce((m, x) => Math.max(m, Number(x && x[champ]) || 0), 0);
    });

    // Entier avec separateur de milliers a la francaise (6 350 et non 6350).
    eleventyConfig.addFilter("nombreFr", function (n) {
        return Number.isFinite(Number(n)) && n !== null ? new Intl.NumberFormat("fr-FR").format(Number(n)) : "";
    });

    // Seuil d'indexation d'une page tag, en nombre d'appels reellement affiches.
    //
    // Sur les 1266 pages tag generees, 226 n'affichent aucun appel (leur unique
    // appel est clos, isActiveCall le retire) et 822 n'en affichent qu'un. Des
    // centaines de pages qui ne different que par un titre : Google les regroupe
    // en doublons et choisit lui-meme un representant, d'ou les motifs « page en
    // double » de la Search Console. En dessous du seuil, la page part en
    // noindex -- elle reste generee et navigable pour qui arrive par un lien ou
    // filtre par mot-cle, seule l'indexation tombe.
    //
    // Le compte se fait sur appelAffichable, exactement ce que isActiveCall
    // applique dans tags-pages.njk pour rendre les cartes. La balise doit
    // decrire ce que la page montre : appelOuvert, plus strict, ne convient pas
    // ici (il masquerait des pages qui affichent encore deux appels).
    const SEUIL_INDEXATION_TAG = 2;

    // Un seul point de verite, appele par meta.html pour la balise robots et par
    // sitemap.xml.njk pour l'inclusion de l'URL. Les deux doivent dire la meme
    // chose : annoncer dans le sitemap une URL qu'on marque noindex est une
    // contradiction que la Search Console remonte telle quelle.
    eleventyConfig.addFilter("pageTagIndexable", function (tag) {
        if (!tag || !Array.isArray(tag.calls)) return true;
        return tag.calls.filter(appelAffichable).length >= SEUIL_INDEXATION_TAG;
    });

    // Un appel clos garde sa page (call-pages.njk pagine sur tous les appels,
    // les URLs restent valides), mais elle porte un bandeau d'archive.
    eleventyConfig.addFilter("estAppelCloture", function (call) {
        if (!call) return false;
        return !appelAffichable(call);
    });

    // Balises title et description d'une fiche appel (cf scrapers/metaAppel.mjs).
    // La revue vient de journals.json par ISSN, jamais du libelle scrape ; le rang
    // passe par rangsFnege, comme partout ailleurs sur le site.
    const revueEtRangs = (call, journals) => {
        const revue = trouverRevueDeLAppel(journals, call);
        return { revue, rangs: rangsDeLaRevue(revue) };
    };
    eleventyConfig.addFilter("titreMetaAppel", function (call, journals) {
        const { revue } = revueEtRangs(call, journals);
        return titreMetaAppel({
            titre: call.title || call.metaTitle,
            nomRevue: (revue && revue.titre) || call.journal,
            cloture: !appelAffichable(call),
        });
    });
    eleventyConfig.addFilter("descriptionMetaAppel", function (call, journals) {
        const { revue, rangs } = revueEtRangs(call, journals);
        const ao = revue && revue.acces_ouvert;
        return descriptionMetaAppel({
            nomRevue: (revue && revue.titre) || call.journal,
            rangs,
            echeance: echeanceSoumission(call.dates),
            cloture: !appelAffichable(call),
            dansDoaj: ao && typeof ao.dans_doaj === "boolean" ? ao.dans_doaj : null,
            lienOriginal: Boolean(lienSourceOriginale(call)),
        });
    });

    // <lastmod> du sitemap, fonde sur le contenu (cf scrapers/lastmodSitemap.mjs).
    // Une page sans date fiable n'a pas de lastmod : le gabarit l'omet.
    const normIssn = (v) => (v || "").toString().replace(/[^0-9Xx]/g, "").toUpperCase();
    const indexLastmod = new WeakMap();
    const indexDesDates = (allCalls, journals) => {
        if (indexLastmod.has(allCalls)) return indexLastmod.get(allCalls);
        const parIssn = new Map();
        const parDiscipline = new Map();
        const toutes = [];
        const garder = (map, cle, t) => {
            if (cle && (!map.has(cle) || t > map.get(cle))) map.set(cle, t);
        };
        for (const call of allCalls) {
            const t = lastmodAppel(call);
            if (t === null) continue;
            toutes.push(t);
            garder(parIssn, normIssn(call.issn), t);
            const revue = trouverRevueDeLAppel(journals, call);
            garder(parDiscipline, revue && revue.discipline_code, t);
        }
        const index = { parIssn, parDiscipline, global: plusRecente(toutes) };
        indexLastmod.set(allCalls, index);
        return index;
    };

    // Pages editoriales : date du dernier commit du fichier. Dans un clone
    // superficiel (Cloudflare peut en faire un), tous les fichiers recoivent la
    // date du seul commit present : cette date n'est alors pas fiable, on l'omet.
    let cloneSuperficiel;
    const dateDernierCommit = (inputPath) => {
        try {
            if (cloneSuperficiel === undefined) {
                cloneSuperficiel = execFileSync("git", ["rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).trim() !== "false";
            }
            if (cloneSuperficiel) return null;
            const iso = execFileSync("git", ["log", "-1", "--format=%cI", "--", inputPath], { encoding: "utf8" }).trim();
            const t = Date.parse(iso);
            return Number.isNaN(t) ? null : t;
        } catch {
            return null;
        }
    };

    eleventyConfig.addFilter("lastmodSitemap", function (page, allCalls, journals) {
        const donnees = page.data || {};
        const index = indexDesDates(allCalls || [], journals);
        let t = null;
        if (donnees.call) {
            t = lastmodAppel(donnees.call);
        } else if (donnees.tag && Array.isArray(donnees.tag.calls)) {
            t = plusRecente(donnees.tag.calls.map((c) => lastmodAppel(c)));
        } else if (donnees.revue) {
            const ids = [donnees.revue.eissn, donnees.revue.pissn, donnees.revue.issn_cle].map(normIssn).filter(Boolean);
            t = plusRecente(ids.map((id) => index.parIssn.get(id) ?? null));
        } else if (donnees.discipline) {
            t = index.parDiscipline.get(donnees.discipline.code) ?? null;
        } else if (page.url === "/") {
            t = index.global;
        } else if (/(about|mentions-legales|soutenir)\.html$/.test(page.inputPath || "")) {
            t = dateDernierCommit(page.inputPath);
        }
        // Plafond commun a toutes les pages : aucun lastmod dans le futur, quelle
        // que soit la source de la date (appel, dernier commit, horloge du clone).
        return enIso(plafonner(t));
    });

    // Retire les espaces et l'indentation entre les balises d'une carte d'appel.
    // Limite aux cartes, pas applique a toute la sortie : le x-data de main.html
    // contient des commentaires « // » dans un attribut, que replier les retours a la
    // ligne mettrait en commentaire. Les cartes n'ont ni script, ni <pre>.
    eleventyConfig.addPairedShortcode("compact", (contenu) => contenu.replace(/\s+/g, " ").replace(/> </g, "><").trim());

    // Disciplines pour le filtre de l'accueil : code, nom et slug seulement. La
    // description (introduction de la page discipline) n'y sert a rien et pesait
    // 7,5 Ko d'attributs echappes dans le HTML de l'accueil.
    eleventyConfig.addFilter("disciplinesPourFiltre", (liste) =>
        (liste || []).map(({ code, nom, slug }) => ({ code, nom, slug })));

    eleventyConfig.addShortcode("currentYear", () => `${new Date().getFullYear()}`);

    eleventyConfig.addPassthroughCopy('www/rss.xml');
    eleventyConfig.addPassthroughCopy('www/journal/*.xml');
    eleventyConfig.addPassthroughCopy('www/tag/*.xml');
    eleventyConfig.addPassthroughCopy('www/public/favicon');
    eleventyConfig.addPassthroughCopy('www/public/fonts');
    eleventyConfig.addPassthroughCopy('www/public/soutiens');
    eleventyConfig.addPassthroughCopy({
        './node_modules/alpinejs/dist/cdn.min.js': './public/js/alpine.min.js',
    });
}

export const config = {
    htmlTemplateEngine: "njk",
    dir: {
        input: "www",
        includes: "_includes",
        data: "_data",
        output: "public"
    },
}