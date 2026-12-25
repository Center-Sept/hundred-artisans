-- 015-mfa-challenge-context.sql
-- 给 MFA 登录挑战增加来源方法与身份源绑定。
--
-- 背景：密码登录与 LDAP 密码校验是两条入口，但共用 mfa_challenges。若不记录来源，
-- 一个入口签发的 challengeToken 可以在另一个入口兑换，等于绕过该入口的认证路径。
-- method 默认 'password'，既有行与既有 /api/auth/mfa/verify 行为不变；
-- LDAP 第二步必须带 method='ldap' 且 providerId 与签发时一致。
--
-- provider_id 不设外键：身份源被删除后，第二步查询自然失败并按无效挑战处理，
-- 不需要级联删除历史挑战（挑战本身 5 分钟过期）。

alter table mfa_challenges
  add column method text not null default 'password'
    check (method in ('password', 'ldap'));

alter table mfa_challenges
  add column provider_id integer;
