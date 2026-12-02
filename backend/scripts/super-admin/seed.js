// Creates (or updates) the Tael Bot platform super admin: the account that signs in to /platform.
//
// It belongs to no organization, so it never sees a tenant's conversations, customers, channels or webhooks;
// the platform console shows tenants as counts only. Run inside the backend container (uses POSTGRES_*):
//
//   SUPER_ADMIN_EMAIL=ops@taelbot.com SUPER_ADMIN_PASSWORD='...' SUPER_ADMIN_NAME='إدارة تيل بوت' \
//   [SUPER_ADMIN_PHONE=05XXXXXXXX] node scripts/super-admin/seed.js
//
// SUPER_ADMIN_PHONE turns on an SMS login code for every sign-in (recommended).
// The password is read from the environment, never from arguments, so it stays out of shell history and `ps`.
// Refuses an email that already belongs to a tenant member: a tenant account cannot become the platform account.
// Revoke:  node scripts/super-admin/seed.js --revoke   (with SUPER_ADMIN_EMAIL) – the account is demoted
// to a plain user with no organization; open platform sessions stop working at once.
const bcrypt = require('bcrypt');
const { pg } = require('../transfer-main-to-branches/env');

const email = String(process.env.SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
const password = String(process.env.SUPER_ADMIN_PASSWORD || '');
const fullName = String(process.env.SUPER_ADMIN_NAME || 'إدارة تيل بوت').trim();
// Arabic-Indic (٠-٩) and Persian (۰-۹) digits are accepted as typed.
const phoneRaw = String(process.env.SUPER_ADMIN_PHONE || '')
  .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
  .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
  .replace(/\D/g, '');
const revoke = process.argv.includes('--revoke');

const fail = (message) => { console.error(`✗ ${message}`); process.exit(1); };

function normalizePhone(digits) {
  if (!digits) return null;
  let phone = digits;
  if (phone.startsWith('00')) phone = phone.slice(2);
  if (phone.startsWith('05')) phone = `966${phone.slice(1)}`;
  else if (phone.startsWith('5') && phone.length === 9) phone = `966${phone}`;
  if (!/^9665\d{8}$/.test(phone) && !/^\d{10,15}$/.test(phone)) fail('SUPER_ADMIN_PHONE is not a valid mobile number.');
  return phone;
}

(async () => {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Set SUPER_ADMIN_EMAIL.');
  const client = pg();
  await client.connect();
  try {
    // Runs outside a transaction: PostgreSQL refuses ADD VALUE inside one on older versions.
    await client.query(`ALTER TYPE "users_role_enum" ADD VALUE IF NOT EXISTS 'super_admin'`);

    const { rows: [existing] } = await client.query('SELECT id, role FROM users WHERE LOWER(email) = $1', [email]);

    if (revoke) {
      if (!existing || existing.role !== 'super_admin') fail('No super admin with that email.');
      await client.query(`UPDATE users SET role = 'admin', "updatedAt" = now() WHERE id = $1`, [existing.id]);
      console.log(`✓ ${email} is no longer a super admin.`);
      return;
    }

    if (password.length < 12) fail('Set SUPER_ADMIN_PASSWORD (12 characters or more).');
    const phone = normalizePhone(phoneRaw);
    const hash = await bcrypt.hash(password, 10);

    if (existing) {
      const { rows: [{ n }] } = await client.query('SELECT COUNT(*)::int AS n FROM organization_members WHERE "userId" = $1', [existing.id]);
      if (n > 0) fail(`${email} is a member of ${n} organization(s). Use a separate email for the platform account.`);
      await client.query(
        `UPDATE users SET role = 'super_admin', password = $2, "fullName" = $3, "phoneNumber" = COALESCE($4, "phoneNumber"), "updatedAt" = now() WHERE id = $1`,
        [existing.id, hash, fullName, phone],
      );
      console.log(`✓ Updated super admin ${email}.`);
    } else {
      await client.query(
        `INSERT INTO users (email, password, "fullName", "phoneNumber", role) VALUES ($1, $2, $3, $4, 'super_admin')`,
        [email, hash, fullName, phone],
      );
      console.log(`✓ Created super admin ${email}.`);
    }
    console.log(phone ? '  Sign-in asks for an SMS code.' : '  No phone set: sign-in is password only. Set SUPER_ADMIN_PHONE to add an SMS code.');
    console.log('  Sign in at /login; the account opens /platform.');
  } finally {
    await client.end();
  }
})().catch((error) => fail(error.message));
