-- Platform super admin role (users.role = 'super_admin'). See scripts/super-admin/seed.js.
-- Only needed when TYPEORM_SYNCHRONIZE=false. Safe to run more than once (PostgreSQL 12+).
-- scripts/super-admin/seed.js runs this statement itself, so running the seed is enough.
ALTER TYPE "users_role_enum" ADD VALUE IF NOT EXISTS 'super_admin';
