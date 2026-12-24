// Public settings for HealthBand accounts (Supabase).
// Both values are safe to publish: the publishable key only allows what the Row Level Security
// rules in supabase/schema.sql permit. Never put a secret key (sb_secret_...) here.
// Leave them empty to run HealthBand in guest-only mode.
window.HB_CONFIG = window.HB_CONFIG || {
  supabaseUrl: '',   // e.g. https://abcdefghijklmnop.supabase.co
  supabaseKey: '',   // e.g. sb_publishable_...
};
