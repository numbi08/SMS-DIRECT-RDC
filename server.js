const express = require('express');
const path = require('path');
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://mjcxelfqpywqtnttrsrl.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.warn('Attention : SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY est manquante.');
}

const supabaseAdmin = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY || 'missing-service-role-key',
  { auth: { persistSession: false } }
);

app.use(express.json({ limit: '1mb' }));

// Servir les fichiers statiques depuis public/
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));

// Vérification rapide de santé pour Render
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, service: 'sms-direct' });
});

// Création d'un dépôt via le backend (service role)
app.post('/api/deposits', async (req, res) => {
  try {
    const {
      user_id,
      email,
      country,
      method,
      operator,
      sender_phone,
      transaction_ref,
      tx_reference,
      amount_cdf,
      amount,
      currency
    } = req.body || {};

    const finalRef = transaction_ref || tx_reference;
    const finalAmount = Number(amount_cdf ?? amount);

    if (!user_id || !finalRef || !Number.isFinite(finalAmount) || finalAmount <= 0) {
      return res.status(400).json({ error: 'Champs obligatoires manquants ou invalides.' });
    }

    const payload = {
      user_id,
      email: email || null,
      country: country || 'CD',
      method: method || operator || 'airtel_cd',
      currency: currency || 'CDF',
      amount: finalAmount,
      tx_reference: finalRef,
      status: 'pending'
    };

    if (operator) payload.operator = operator;
    if (sender_phone) payload.sender_phone = sender_phone;

    const { data, error } = await supabaseAdmin
      .from('deposits')
      .insert([payload])
      .select()
      .single();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    return res.status(201).json({ deposit: data });
  } catch (err) {
    console.error('Erreur /api/deposits :', err);
    return res.status(500).json({ error: 'Erreur serveur lors de la création du dépôt.' });
  }
});

// Fallback SPA vers public/index.html (avec secours à la racine si besoin)
app.get('*', (req, res) => {
  const publicIndex = path.join(publicDir, 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');

  if (fs.existsSync(publicIndex)) {
    return res.sendFile(publicIndex);
  }
  if (fs.existsSync(rootIndex)) {
    return res.sendFile(rootIndex);
  }
  return res.status(404).send('index.html introuvable.');
});

app.listen(PORT, () => {
  console.log(`SMSDirect serveur démarré sur le port ${PORT}`);
});
