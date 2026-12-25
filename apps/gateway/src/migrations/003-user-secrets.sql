create table user_secrets (
  user_id    integer not null references users(id) on delete cascade,
  kind       text    not null,
  nonce      blob    not null,
  ciphertext blob    not null,
  tag        blob    not null,
  updated_at text    not null,
  primary key (user_id, kind)
);
