const express = require('express');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.warn('Attention : SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY est manquant.');
}

const supabaseAdmin = createClient(
  SUPABASE_URL || 'https://jdjmyutdfbmpngzwgmyiq.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY || 'missing-service-role-key'
);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'SMSDirect RDC',
    airtel_money_number: process.env.AIRTEL_MONEY_NUMBER || '',
    mpesa_number: process.env.MPESA_NUMBER || ''
  });
});

app.get('/api/config', (req, res) => {
  res.json({
    airtel_money_number: process.env.AIRTEL_MONEY_NUMBER || '',
    mpesa_number: process.env.MPESA_NUMBER || ''
  });
});

app.post('/api/deposits', async (req, res) => {
  try {
    const { user_id, operator, sender_phone, transaction_ref, amount_cdf } = req.body;
    if (!user_id || !operator || !sender_phone || !transaction_ref || !amount_cdf) {
      return res.status(400).json({ error: 'Champs obligatoires manquants.' });
    }

    const { data, error } = await supabaseAdmin
      .from('deposits')
      .insert([{
        user_id,
        operator,
        sender_phone,
        transaction_ref,
        amount_cdf: Number(amount_cdf),
        status: 'PENDING'
      }])
      .select()
      .single();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.status(201).json({ deposit: data });
  } catch (err) {
    res.status(500).json({ error: 'Erreur serveur lors de la création du dépôt.' });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`SMSDirect serveur démarré sur le port ${PORT}`);
});
