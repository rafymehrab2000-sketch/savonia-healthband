// Public settings for HealthBand accounts (Supabase).
// Both values are safe to publish: the publishable key only allows what the Row Level Security
// rules in supabase/schema.sql permit. Never put a secret key (sb_secret_...) here.
// Set both to '' to run HealthBand in guest-only mode. Project: savonia-healthband (Supabase, West EU / Ireland).
window.HB_CONFIG = window.HB_CONFIG || {
  supabaseUrl: 'https://sxmbtgwqdplqxbclolqw.supabase.co',
  supabaseKey: 'sb_publishable_QKdqGpIr4QH60EsWVcVzbw_D4kJiNdl',
  google: false,     // true once the Google provider is enabled in Supabase (Authentication -> Sign In / Providers)
};
