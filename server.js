const express = require('express');
const cors = require('cors');
const axios = require('axios');
const Anthropic = require('@anthropic-ai/sdk');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── Cache mémoire 5 minutes ──────────────────────────────────────────────
const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

// ─── LeBonCoin via Apify ──────────────────────────────────────────────────
async function searchLeBonCoin({ marque, modele, prixMin, prixMax, kmMax, anneeMin, localisation }) {
  try {
    const params = new URLSearchParams({ category: '2' });
    if (marque) params.append('brand', marque);
    if (modele) params.append('model', modele);
    if (prixMin || prixMax) params.append('price', `${prixMin || ''}-${prixMax || ''}`);
    if (localisation) params.append('locations', localisation);
    const searchUrl = `https://www.leboncoin.fr/recherche?${params}`;

    const { data } = await axios.post(
      `https://api.apify.com/v2/acts/clearpath~leboncoin-api/run-sync-get-dataset-items?token=${process.env.APIFY_API_TOKEN}&timeout=60`,
      { startUrls: [{ url: searchUrl }], maxResults: 20 },
      { timeout: 70000 }
    );

    return (data || []).map(item => ({
      id: `lbc-${item.list_id}`,
      titre: item.subject || 'Annonce LeBonCoin',
      prix: item.price?.[0] || 0,
      annee: item.attributes?.find(a => a.key === 'regdate')?.value_label || null,
      km: parseInt(item.attributes?.find(a => a.key === 'mileage')?.value_label) || null,
      carburant: item.attributes?.find(a => a.key === 'fuel')?.value_label || null,
      boite: item.attributes?.find(a => a.key === 'gearbox')?.value_label || null,
      ville: item.location?.city || '',
      vendeur: item.owner?.name || 'Particulier',
      typeVendeur: item.owner?.type === 'pro' ? 'Professionnel' : 'Particulier',
      telephone: item.owner?.phone || null,
      photo: item.images?.thumb_url || null,
      url: item.url || `https://www.leboncoin.fr/voitures/${item.list_id}.htm`,
      plateforme: 'LeBonCoin',
      badge: '#FF6E14',
    }));
  } catch (err) {
    console.error('[LBC]', err.message);
    return [];
  }
}

// ─── AutoScout24 via Apify ────────────────────────────────────────────────
async function searchAutoScout24({ marque, modele, prixMin, prixMax, kmMax, anneeMin }) {
  try {
    const { data } = await axios.post(
      `https://api.apify.com/v2/acts/fayoussef~autoscout24/run-sync-get-dataset-items?token=${process.env.APIFY_API_TOKEN}&timeout=60`,
      {
        make: marque || '',
        model: modele || '',
        priceFrom: prixMin || 0,
        priceTo: prixMax || 999999,
        mileageTo: kmMax || 999999,
        firstRegistrationFrom: anneeMin || 2000,
        country: 'F',
        maxResults: 20,
      },
      { timeout: 70000 }
    );

    return (data || []).map(item => ({
      id: `as24-${item.id || Math.random().toString(36).slice(2)}`,
      titre: `${item.make || ''} ${item.model || ''} ${item.version || ''}`.trim(),
      prix: item.price || 0,
      annee: item.firstRegistration?.split('/')?.[1] || null,
      km: item.mileage || null,
      carburant: item.fuel || null,
      boite: item.gearbox || null,
      ville: item.location?.city || '',
      vendeur: item.seller?.name || 'Vendeur',
      typeVendeur: item.seller?.type === 'dealer' ? 'Professionnel' : 'Particulier',
      telephone: item.seller?.phone || null,
      photo: item.images?.[0] || null,
      url: item.url || 'https://www.autoscout24.fr',
      plateforme: 'AutoScout24',
      badge: '#003082',
    }));
  } catch (err) {
    console.error('[AS24]', err.message);
    return [];
  }
}

// ─── Analyse IA Claude ────────────────────────────────────────────────────
async function analyserAnnonce(annonce) {
  try {
    const msg = await anthropic.messages.create({
      model: 'claude-opus-4-5',
      max_tokens: 250,
      messages: [{
        role: 'user',
        content: `Analyse cette annonce en 3 phrases courtes :
Véhicule : ${annonce.titre}
Prix : ${annonce.prix}€ | Année : ${annonce.annee} | Km : ${annonce.km?.toLocaleString() || '?'} km
Vendeur : ${annonce.typeVendeur} — ${annonce.ville}

Réponds : 1) Bonne affaire ? 2) Points à vérifier. 3) Note /10.`
      }]
    });
    return msg.content[0].text;
  } catch {
    return null;
  }
}

// ─── POST /api/recherche ──────────────────────────────────────────────────
app.post('/api/recherche', async (req, res) => {
  const params = req.body;
  const key = JSON.stringify(params);

  const cached = cache.get(key);
  if (cached && Date.now() - cached.t < CACHE_TTL) {
    return res.json({ ...cached.d, cached: true });
  }

  try {
    const [r1, r2] = await Promise.allSettled([
      searchLeBonCoin(params),
      searchAutoScout24(params),
    ]);

    let annonces = [
      ...(r1.status === 'fulfilled' ? r1.value : []),
      ...(r2.status === 'fulfilled' ? r2.value : []),
    ];

    // Dédoublonnage
    const seen = new Set();
    annonces = annonces.filter(a => {
      const k = `${a.titre.toLowerCase().slice(0,15)}-${Math.round(a.prix/500)*500}`;
      if (seen.has(k)) return false;
      seen.add(k); return true;
    });

    annonces.sort((a, b) => a.prix - b.prix);

    // Analyse IA top 3
    await Promise.all(annonces.slice(0, 3).map(async (a) => {
      a.analyseIA = await analyserAnnonce(a);
    }));

    const prix = annonces.map(a => a.prix).filter(Boolean);
    const stats = {
      total: annonces.length,
      prixMoyen: prix.length ? Math.round(prix.reduce((s,p)=>s+p,0)/prix.length) : 0,
      prixMin: prix.length ? Math.min(...prix) : 0,
      plateformes: [...new Set(annonces.map(a=>a.plateforme))].length,
      particuliers: annonces.filter(a=>a.typeVendeur==='Particulier').length,
      pros: annonces.filter(a=>a.typeVendeur==='Professionnel').length,
    };

    const result = { annonces, stats };
    cache.set(key, { d: result, t: Date.now() });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /api/analyser ───────────────────────────────────────────────────
app.post('/api/analyser', async (req, res) => {
  const analyse = await analyserAnnonce(req.body);
  res.json({ analyse });
});

// ─── GET /api/health ──────────────────────────────────────────────────────
app.get('/api/health', (_, res) => res.json({
  ok: true,
  anthropic: !!process.env.ANTHROPIC_API_KEY,
  apify: !!process.env.APIFY_API_TOKEN,
}));

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`\n🚗  AutoAI Backend → http://localhost:${PORT}`);
  console.log(`   Anthropic : ${process.env.ANTHROPIC_API_KEY ? '✅' : '❌ MANQUANT'}`);
  console.log(`   Apify     : ${process.env.APIFY_API_TOKEN ? '✅' : '❌ MANQUANT'}\n`);
});
