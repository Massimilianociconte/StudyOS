-- Appelli condivisi dei gruppi, cronologia delle modifiche e correzioni del gruppo al catalogo BARB.
-- Da eseguire nel SQL Editor dopo groups.sql (versione del 12/11), sharing.sql e people.sql. Rieseguibile.
--
-- Un appello del gruppo (corso + data + tipo di prova) esiste una volta sola per gruppo: lo vedono
-- tutti i membri, lo modifica chiunque, lo elimina solo chi l'ha aggiunto o chi gestisce il gruppo.
-- Le scritture passano solo dalle funzioni qui sotto: controllano la versione da cui parte chi
-- modifica (`conflict` se nel frattempo è cambiato), scrivono la cronologia e la voce di attività.
-- Le scelte personali (appello scelto, stato, voto, promemoria) non stanno qui: sono dati personali
-- (`examPlan` in studyos_items) e il gruppo non le vede.

do $$
begin
  if to_regclass('public.studyos_groups') is null
     or to_regclass('public.studyos_group_members') is null
     or to_regclass('public.studyos_group_activity') is null
     or to_regprocedure('public.studyos_group_stamp()') is null
     or to_regprocedure('public.studyos_is_group_member(text)') is null
     or to_regprocedure('public.studyos_group_role(text)') is null
     or not exists (select 1 from pg_trigger
                    where tgrelid = to_regclass('public.studyos_group_members')
                      and tgname = 'studyos_group_members_pin_identity' and not tgisinternal
                      and tgenabled in ('O', 'A') and tgtype = 19
                      and tgattr = ''::int2vector and tgqual is null
                      and tgfoid = to_regprocedure('public.studyos_group_members_pin_identity()')) then
    raise exception 'Esegui prima groups.sql (versione del 12/11 o successiva): mancano tabelle, funzioni o la guardia sulle righe dei membri.';
  end if;
end $$;

-- Gli id dei gruppi li sceglie il client (forma «studyGroup_…»): niente testo libero (email, spazi) in un id che
-- viaggia verso gli agenti. «not valid»: i gruppi già salvati restano, solo i nuovi devono avere la forma giusta.
alter table public.studyos_groups drop constraint if exists studyos_groups_id_shape;
alter table public.studyos_groups add constraint studyos_groups_id_shape
  check (id ~ '^[A-Za-z0-9_-]{1,120}$') not valid;

-- Il nome di un gruppo arriva a tutti i membri e ai loro agenti: al massimo 120 caratteri quando lo si scrive o lo si
-- cambia (l'app ha lo stesso limite). Niente vincolo CHECK: i gruppi già salvati con un nome più lungo restano e si
-- possono ancora modificare finché il nome non cambia. L'app scrive con un upsert (insert … on conflict do update):
-- anche l'insert che riporta il nome già salvato non è un cambio.
create or replace function public.studyos_groups_name_limit()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  if coalesce(char_length(new.name), 0) <= 120 then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.name is not distinct from old.name then
    return new;
  end if;
  if tg_op = 'INSERT' and exists (select 1 from public.studyos_groups as g where g.id = new.id and g.name = new.name) then
    return new;
  end if;
  raise exception 'Il nome del gruppo può avere al massimo 120 caratteri.' using errcode = '23514';
end;
$$;

revoke all on function public.studyos_groups_name_limit() from public, anon, authenticated;

drop trigger if exists studyos_groups_name_limit on public.studyos_groups;
create trigger studyos_groups_name_limit
  before insert or update on public.studyos_groups
  for each row execute function public.studyos_groups_name_limit();

-- ---------------------------------------------------------------------------------------------
-- Funzioni pure
-- ---------------------------------------------------------------------------------------------

-- Nome del corso confrontabile: accenti tolti, solo lettere e cifre ASCII minuscole, spazi singoli.
-- Stessa regola di normalizeCourseName in src/lib/groupExams.ts (stessi esempi nei due test).
create or replace function public.studyos_course_norm(p_name text)
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select btrim(lower(regexp_replace(
    translate(coalesce(p_name, ''),
      'ÀÁÂÃÄÅàáâãäåÈÉÊËèéêëÌÍÎÏìíîïÒÓÔÕÖòóôõöÙÚÛÜùúûüÇçÑñ',
      'AAAAAAaaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuCcNn'),
    '[^A-Za-z0-9]+', ' ', 'g')))
$$;

-- Giorno AAAA-MM-GG valido, altrimenti null (mai un errore).
create or replace function public.studyos_try_date(p_value text)
returns date
language plpgsql
stable
set search_path = pg_catalog
as $$
begin
  if p_value is null or p_value !~ '^\d{4}-\d{2}-\d{2}$' then
    return null;
  end if;
  return p_value::date;
exception when others then
  return null;
end;
$$;

create or replace function public.studyos_exam_kind_label(p_kind text)
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select case p_kind
    when 'appello' then 'Appello'
    when 'preappello' then 'Preappello'
    when 'prova_in_itinere' then 'Prova in itinere'
    when 'scritto' then 'Scritto'
    when 'orale' then 'Orale'
    when 'laboratorio' then 'Laboratorio'
    else 'Altra prova'
  end
$$;

-- Regola unica sulle email (stessa di src/lib/institutionalEmail.ts; stessi esempi in
-- tests/fixtures/emailVectors.json, da cui nasce scripts/supabase/email-vectors-tests.sql):
-- 1. il testo si normalizza: NFKC («＠» e «﹫» diventano «@»), niente caratteri invisibili (U+00AD, U+200B-200F,
--    U+202A-202E, U+2060, U+2066-2069, U+FEFF), gli spazi strani (U+0085, U+2028, U+2029, U+1680) diventano spazi;
--    «&#64;», «&#x40;», «&commat;» e «%40» diventano «@», «(at)», «[at]», «{at}» solo se attaccati a qualcosa da
--    tutti e due i lati («bea(at)gmail.com» sì, «Sede di Asti (AT), aula 3» no). Nei link (campi url e website,
--    p_url) «%40» resta com'è nel percorso di un indirizzo http(s), cioè dalla prima «/», «?» o «#» dopo il nome
--    del sito (i link di Teams e di Google Calendar hanno «%40thread.v2», «%40group.calendar.google.com»); vale
--    «@» nel destinatario di un «mailto:» e prima del percorso (dove stanno utente e password). Senza nessuna «@»
--    il testo resta com'è stato scritto (nessuna normalizzazione visibile);
-- 2. più di 10 «@» in un valore, oppure un valore con «@» che normalizzato è più lungo di oltre 32 caratteri (NFKC: «ﷺ» da
--    solo diventa 18 caratteri): tutto il valore diventa «[email nascosta]» (così il lavoro per valore resta piccolo);
-- 3. ogni corsa di caratteri senza spazi ASCII che contiene una «@» è UN candidato (oltre 300 caratteri Unicode:
--    sempre nascosto per intero; una corsa lunga senza «@», un link, resta);
-- 4. si toglie dal candidato l'inizio (virgolette, parentesi aperte, «mailto:») e la fine (punteggiatura): il
--    resto si tiene solo se è per intero «parte-locale@unimi.it», parte locale ASCII `[A-Za-z0-9._+-]+`, dominio
--    confrontato solo con maiuscole/minuscole ASCII; altrimenti tutto il candidato diventa «[email nascosta]». Se
--    il candidato nascosto inizia con «@» si nasconde anche la corsa prima, se finisce con «@» anche quella dopo.
-- Gli indirizzi tenuti restano con le loro maiuscole.
drop function if exists public.studyos_hide_emails_normalized(text, boolean);
drop function if exists public.studyos_hide_emails(text);
drop function if exists public.studyos_hide_emails(text, boolean);
drop function if exists public.studyos_only_unimi_emails(text);
drop function if exists public.studyos_email_normalize(text);

create or replace function public.studyos_email_normalize(p_text text, p_url boolean default false)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v text := coalesce(p_text, '');
  v_head text;
  v_path text;
begin
  -- NFKC, invisibili e spazi strani riguardano solo caratteri fuori da ASCII: un testo tutto ASCII non cambia
  -- (in UTF-8 ha tanti byte quanti caratteri), e un testo già in forma NFKC non si ricompone.
  if octet_length(v) <> char_length(v) then
    if not (v is nfkc normalized) then
      v := normalize(v, nfkc);
    end if;
    v := regexp_replace(regexp_replace(v, '[\u00AD\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]', '', 'g'),
      '[\u0085\u2028\u2029\u1680]', ' ', 'g');
  end if;
  -- Le «@» scritte in altro modo iniziano tutte con «&», «(», «[» o «{».
  if strpos(v, '&') > 0 or strpos(v, '(') > 0 or strpos(v, '[') > 0 or strpos(v, '{') > 0 then
    v := regexp_replace(v,
      '&#0*64;|&#[xX]0*40;|&[cC][oO][mM][mM][aA][tT];|(?<=[^ \t\n\r\f\v])(?:\([aA][tT]\)|\[[aA][tT]\]|\{[aA][tT]\})(?=[^ \t\n\r\f\v])',
      '@', 'g');
  end if;
  if strpos(v, '%40') = 0 then
    return v;
  end if;
  if p_url then
    v_head := substring(v from '^[hH][tT][tT][pP][sS]?://[^/?# \t\n\r\f\v]*');
    if v_head is not null then
      v_path := substring(substr(v, char_length(v_head) + 1) from '^[^ \t\n\r\f\v]*');
      return replace(v_head, '%40', '@') || v_path
        || replace(substr(v, char_length(v_head) + char_length(v_path) + 1), '%40', '@');
    end if;
  end if;
  return replace(v, '%40', '@');
end;
$$;

-- Nasconde gli indirizzi; con p_keep restano gli @unimi.it (solo nei campi email e contatto del catalogo), con
-- p_url il testo è un link (campi url e website). Lavoro piccolo e lineare per valore: si guardano solo le corse
-- con «@» (al massimo 10) e le corse vicine, con poche istruzioni per «@»; il resto del testo si copia com'è.
-- Mai un errore per il contenuto: con p_safe (il default) qualsiasi problema dà «[email nascosta]» per tutto il
-- valore (p_safe = false: senza sottotransazione, l'errore sale a chi chiama). Si usa alla scrittura (copie per gli
-- agenti, controlli delle correzioni) e per i nomi dei gruppi nello snapshot.
create or replace function public.studyos_hide_emails(p_text text, p_keep boolean default false,
  p_url boolean default false, p_safe boolean default true)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v text;
  w text[];
  v_parts text[];
  v_prefix text := '';
  v_cur text;
  v_runs text[] := '{}';
  v_gaps text[] := '{}';
  v_shown text[];
  v_full boolean[];
  v_first boolean[];
  v_last boolean[];
  v_core text;
  v_rest text;
  v_region text;
  v_n integer;
  v_k integer;
  v_i integer;
  v_j integer;
  v_near boolean := false;
  v_out text;
begin
  if p_safe then
    begin
      return public.studyos_hide_emails(p_text, p_keep, p_url, false);
    exception when others then
      return '[email nascosta]';
    end;
  end if;
  if p_text is null then
    return null;
  end if;
  v := public.studyos_email_normalize(p_text, p_url);
  if strpos(v, '@') = 0 then
    return p_text;
  end if;
  -- Un testo che la normalizzazione allunga di molto (U+FDFA: 1 carattere, 18 dopo NFKC) non si analizza: il lavoro
  -- e l'uscita restano limitati dalla lunghezza scritta.
  if char_length(v) > char_length(p_text) + 32
     or octet_length(v) - octet_length(replace(v, '@', '')) > 10 then
    return '[email nascosta]';
  end if;
  -- Le corse con «@» (v_runs) e il testo fra l'una e l'altra (v_gaps[j]: dopo la corsa j; l'ultimo è la coda).
  -- Si divide alle «@»: un pezzo senza spazi sta tutto nella corsa; uno con spazi dà la fine della corsa prima
  -- (fino al primo spazio), il testo in mezzo e l'inizio della corsa dopo (dall'ultimo spazio). I confini si
  -- cercano in w, lo stesso testo con ogni spazio ASCII scritto « » (stesse posizioni; regexp_replace, molto
  -- più veloce di translate sui testi lunghi).
  v_parts := string_to_array(v, '@');
  w := string_to_array(regexp_replace(v, '[\t\n\r\f\v]', ' ', 'g'), '@');
  v_n := array_length(v_parts, 1);
  v_j := strpos(reverse(w[1]), ' ');
  if v_j > 0 then
    v_prefix := left(v_parts[1], char_length(v_parts[1]) - v_j + 1);
    v_cur := right(v_parts[1], v_j - 1);
  else
    v_cur := v_parts[1];
  end if;
  for v_k in 2 .. v_n loop
    v_i := strpos(w[v_k], ' ');
    if v_i = 0 then
      v_cur := v_cur || '@' || v_parts[v_k];
    else
      v_j := strpos(reverse(w[v_k]), ' ');
      v_runs := v_runs || (v_cur || '@' || left(v_parts[v_k], v_i - 1));
      v_gaps := v_gaps || substr(v_parts[v_k], v_i, char_length(v_parts[v_k]) - v_j + 2 - v_i);
      v_cur := right(v_parts[v_k], v_j - 1);
    end if;
  end loop;
  -- Dopo l'ultima «@»: se l'ultimo pezzo aveva uno spazio, quello che resta è testo (fine della coda); altrimenti
  -- è l'ultima corsa.
  if v_i = 0 then
    v_runs := v_runs || v_cur;
    v_gaps := v_gaps || ''::text;
  else
    v_gaps[array_length(v_gaps, 1)] := v_gaps[array_length(v_gaps, 1)] || v_cur;
  end if;
  v_n := array_length(v_runs, 1);
  v_shown := v_runs;
  v_full := array_fill(false, array[v_n]);
  v_first := v_full;
  v_last := v_full;
  for v_k in 1 .. v_n loop
    if char_length(v_runs[v_k]) > 300 then
      v_full[v_k] := true;
      continue;
    end if;
    -- Inizio (virgolette, parentesi aperte, poi «mailto:») e fine (punteggiatura) del candidato: v_rest è il resto.
    v_core := ltrim(v_runs[v_k], '''’`*"(<[');
    if translate(left(v_core, 7), 'MAILTO', 'mailto') = 'mailto:' then
      v_core := substr(v_core, 8);
    end if;
    v_rest := rtrim(v_core, '.,;:!?)>]''’`*"');
    if p_keep and v_rest ~ '^[A-Za-z0-9._+-]+@[uU][nN][iI][mM][iI]\.[iI][tT]$' then
      continue;
    end if;
    v_shown[v_k] := left(v_runs[v_k], char_length(v_runs[v_k]) - char_length(v_core)) || '[email nascosta]'
      || right(v_core, char_length(v_core) - char_length(v_rest));
    -- La corsa prima: l'ultima del testo in mezzo, o la corsa con «@» prima se in mezzo ci sono solo spazi.
    if left(v_rest, 1) = '@' then
      if (case when v_k = 1 then v_prefix else v_gaps[v_k - 1] end) ~ '[^ \t\n\r\f\v]' then
        v_last[v_k] := true;
        v_near := true;
      elsif v_k > 1 then
        v_full[v_k - 1] := true;
      end if;
    end if;
    -- La corsa dopo: la prima del testo in mezzo, o la corsa con «@» dopo.
    if right(v_rest, 1) = '@' then
      if v_gaps[v_k] ~ '[^ \t\n\r\f\v]' then
        v_first[v_k] := true;
        v_near := true;
      elsif v_k < v_n then
        v_full[v_k + 1] := true;
      end if;
    end if;
  end loop;
  v_out := v_prefix;
  if not v_near then
    for v_k in 1 .. v_n loop
      v_out := v_out || case when v_full[v_k] then '[email nascosta]' else v_shown[v_k] end || v_gaps[v_k];
    end loop;
    return v_out;
  end if;
  -- Corse vicine da nascondere: in un testo in mezzo la prima corsa (v_first della corsa prima) e/o l'ultima
  -- (v_last della corsa dopo); se c'è una corsa sola e la chiedono tutte e due, diventa un solo segnaposto.
  if v_last[1] then
    v_out := reverse(regexp_replace(reverse(v_prefix), '^([ \t\n\r\f\v]*)[^ \t\n\r\f\v]+', '\1]atsocsan liame['));
  end if;
  for v_k in 1 .. v_n loop
    v_region := v_gaps[v_k];
    if v_k < v_n and v_last[v_k + 1] and v_first[v_k]
       and v_region ~ '^[ \t\n\r\f\v]*[^ \t\n\r\f\v]+[ \t\n\r\f\v]*$' then
      v_region := regexp_replace(v_region, '[^ \t\n\r\f\v]+', '[email nascosta]');
    else
      if v_k < v_n and v_last[v_k + 1] then
        v_region := reverse(regexp_replace(reverse(v_region), '^([ \t\n\r\f\v]*)[^ \t\n\r\f\v]+', '\1]atsocsan liame['));
      end if;
      if v_first[v_k] then
        v_region := regexp_replace(v_region, '^([ \t\n\r\f\v]*)[^ \t\n\r\f\v]+', '\1[email nascosta]');
      end if;
    end if;
    v_out := v_out || case when v_full[v_k] then '[email nascosta]' else v_shown[v_k] end || v_region;
  end loop;
  return v_out;
end;
$$;

-- Testo con indirizzi email: vale solo se ogni indirizzo è esattamente @unimi.it (niente
-- sottodomini, niente «@» rimasti, niente trucchi Unicode). Stessa regola di onlyInstitutionalEmails nel client.
create or replace function public.studyos_only_unimi_emails(p_text text, p_url boolean default false)
returns boolean
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v text := public.studyos_email_normalize(p_text, p_url);
begin
  return strpos(v, '@') = 0 or public.studyos_hide_emails(p_text, true, p_url) = v;
end;
$$;

-- Taglia un testo a p_max caratteri al confine di una corsa (spazi ASCII) PRIMA di oscurarlo: mai metà di una parola,
-- quindi mai un pezzo di indirizzo. Se la prima corsa tolta, normalizzata, inizia con «@» (dopo virgolette, parentesi
-- e «mailto:», e non supera 300 caratteri) nel testo intero la regola delle corse vicine nasconderebbe l'ultima corsa
-- tenuta («bea.privata @gmail.com» tagliato fra le due parole): si toglie anche quella (con le corse che, normalizzate,
-- restano vuote). Stesso taglio di cutAtRunBoundary in src/lib/institutionalEmail.ts. Mai un errore: «» se qualcosa
-- va storto.
create or replace function public.studyos_cut_at_run(p_text text, p_max integer)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_kept text;
  v_rest text;
  v_last text;
  v_next text;
begin
  if p_text is null or char_length(p_text) <= p_max then
    return p_text;
  end if;
  v_kept := reverse(regexp_replace(reverse(left(p_text, p_max + 1)), '^[^ \t\n\r\f\v]*[ \t\n\r\f\v]*', ''));
  v_next := substring(public.studyos_email_normalize(substr(p_text, char_length(v_kept) + 1))
    from '^[ \t\n\r\f\v]*([^ \t\n\r\f\v]*)');
  if char_length(v_next) > 300
     or left(regexp_replace(v_next, '^[''’`*"(<\[]*(?:[mM][aA][iI][lL][tT][oO]:)?', ''), 1) is distinct from '@' then
    return v_kept;
  end if;
  loop
    v_rest := reverse(regexp_replace(reverse(v_kept), '^[^ \t\n\r\f\v]*[ \t\n\r\f\v]*', ''));
    v_last := substr(v_kept, char_length(v_rest) + 1);
    v_kept := v_rest;
    exit when v_kept = '' or public.studyos_email_normalize(v_last) ~ '[^ \t\n\r\f\v]';
  end loop;
  return v_kept;
exception when others then
  return '';
end;
$$;

revoke all on function public.studyos_email_normalize(text, boolean) from public, anon, authenticated;
revoke all on function public.studyos_hide_emails(text, boolean, boolean, boolean) from public, anon, authenticated;
revoke all on function public.studyos_only_unimi_emails(text, boolean) from public, anon, authenticated;
revoke all on function public.studyos_cut_at_run(text, integer) from public, anon, authenticated;

-- Versione della regola sulle email (le funzioni qui sopra e studyos_agent_link qui sotto). Appelli e correzioni
-- conservano le copie per gli agenti già oscurate, ciascuna con la versione con cui è stata calcolata: se la regola
-- cambia, si aumenta questo numero e la prossima esecuzione di questo script ricalcola solo le righe con una
-- versione diversa (vedi «Copie per gli agenti» più sotto e docs/group-exams.md).
create or replace function public.studyos_email_rule_version()
returns integer
language sql
immutable
set search_path = pg_catalog
as $$
  select 5
$$;

-- Come decodeURIComponent di JavaScript: ogni «%XX» diventa il suo byte, i byte si leggono in UTF-8. null se una «%»
-- non è seguita da due cifre esadecimali o se i byte non sono UTF-8 valido (anche un carattere nullo): il testo non
-- si può controllare. Mai un errore.
create or replace function public.studyos_url_decode(p_text text)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_out text;
begin
  if p_text is null or strpos(p_text, '%') = 0 then
    return p_text;
  end if;
  if p_text ~ '%(?![0-9A-Fa-f]{2})' then
    return null;
  end if;
  select string_agg(case when r.m[1] is not null
      then convert_from(decode(replace(r.m[1], '%', ''), 'hex'), 'UTF8') else r.m[2] end, '' order by r.n)
    into v_out
    from regexp_matches(p_text, '((?:%[0-9A-Fa-f]{2})+)|([^%]+)', 'g') with ordinality as r (m, n);
  return v_out;
exception when others then
  return null;
end;
$$;

-- Un link di una correzione (campi url e website) come lo vede un agente. Stessa regola di agentCorrectionLink in
-- src/lib/institutionalEmail.ts e di agentUrl in src/agent/project.ts: si decodifica («%40» diventa «@» anche nel
-- percorso) e, se la forma decodificata contiene un indirizzo che non è esattamente @unimi.it, il link non arriva
-- (null): così un link di Teams («…%40thread.v2») o «?to=bea%40gmail.com» resta nell'app ma non va agli agenti. Un
-- link che passa esce come lo dà studyos_hide_emails nei link, con gli @unimi.it. Mai un errore: null.
create or replace function public.studyos_agent_link(p_value text)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_decoded text := public.studyos_url_decode(p_value);
begin
  if p_value is null or v_decoded is null or not public.studyos_only_unimi_emails(v_decoded) then
    return null;
  end if;
  return public.studyos_hide_emails(p_value, true, true);
exception when others then
  return null;
end;
$$;

revoke all on function public.studyos_email_rule_version() from public, anon, authenticated;
revoke all on function public.studyos_url_decode(text) from public, anon, authenticated;
revoke all on function public.studyos_agent_link(text) from public, anon, authenticated;

-- Ogni valore testuale di un oggetto jsonb contiene solo indirizzi @unimi.it (si controlla valore per valore;
-- url e website come link).
create or replace function public.studyos_fields_only_unimi(p_fields jsonb)
returns boolean
language sql
immutable
set search_path = pg_catalog
as $$
  select case when jsonb_typeof(p_fields) = 'object' then not exists (
    select 1 from jsonb_each(p_fields) as e
    where jsonb_typeof(e.value) = 'string'
      and not public.studyos_only_unimi_emails(e.value #>> '{}', e.key in ('url', 'website')))
  else true end
$$;

revoke all on function public.studyos_fields_only_unimi(jsonb) from public, anon, authenticated;

-- Una riga di appello o di correzione per l'app (esito delle funzioni, cronologia): senza le copie per gli agenti
-- (colonne agent_*, vedi «Copie per gli agenti» più sotto). L'app non le usa e la cronologia non le conserva.
create or replace function public.studyos_without_agent_copies(p_row jsonb)
returns jsonb
language sql
immutable
set search_path = pg_catalog
as $$
  select p_row - array['agent_course_name', 'agent_course_norm', 'agent_course_key', 'agent_label', 'agent_room',
    'agent_notes', 'agent_created_by_name', 'agent_updated_by_name', 'agent_deleted_by_name', 'agent_target_label',
    'agent_fields', 'agent_rule']
$$;

revoke all on function public.studyos_without_agent_copies(jsonb) from public, anon, authenticated;

-- Esito delle funzioni di scrittura: { status, row?, message?, field? }.
create or replace function public.studyos_group_result(p_status text, p_row jsonb default null, p_message text default null, p_field text default null)
returns jsonb
language sql
immutable
set search_path = pg_catalog
as $$
  select jsonb_build_object('status', p_status)
    || case when p_row is null then '{}'::jsonb else jsonb_build_object('row', public.studyos_without_agent_copies(p_row)) end
    || case when p_message is null then '{}'::jsonb else jsonb_build_object('message', p_message) end
    || case when p_field is null then '{}'::jsonb else jsonb_build_object('field', p_field) end
$$;

-- ---------------------------------------------------------------------------------------------
-- Tabelle
-- ---------------------------------------------------------------------------------------------

create table if not exists public.studyos_group_exam_sessions (
  id text primary key constraint studyos_gexam_id_shape check (id ~ '^[A-Za-z0-9_-]{1,120}$'),
  group_id text not null references public.studyos_groups (id) on delete cascade,
  course_key text not null constraint studyos_gexam_course_key_shape
    check (course_key ~ '^(barb:[A-Za-z0-9_.:-]{1,120}|nome:[a-z0-9 ]{1,160})$'),
  course_id text,
  course_name text not null constraint studyos_gexam_course_name_len check (char_length(course_name) between 2 and 160),
  course_norm text not null,
  exam_date date not null,
  kind text not null constraint studyos_gexam_kind
    check (kind in ('appello', 'preappello', 'prova_in_itinere', 'scritto', 'orale', 'laboratorio', 'altro')),
  label text not null default '' constraint studyos_gexam_label_len check (char_length(label) <= 80),
  exam_time text constraint studyos_gexam_time_shape check (exam_time is null or exam_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  room text not null default '' constraint studyos_gexam_room_len check (char_length(room) <= 120),
  notes text not null default '' constraint studyos_gexam_notes_len check (char_length(notes) <= 1000),
  registration_opens date,
  registration_closes date,
  barb_session_id text,
  source text not null default 'member' constraint studyos_gexam_source check (source in ('member', 'barb')),
  version integer not null default 1,
  created_by text not null,
  created_by_name text not null default '',
  updated_by text not null,
  updated_by_name text not null default '',
  deleted_at timestamptz,
  deleted_by text,
  deleted_by_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Un appello vivo per corso + data + tipo, sia con la chiave del corso sia con il nome normalizzato
-- (un membro sceglie il corso dal catalogo, un altro lo scrive a mano: resta un solo appello).
create unique index if not exists studyos_gexam_live_key
  on public.studyos_group_exam_sessions (group_id, course_key, exam_date, kind) where deleted_at is null;
create unique index if not exists studyos_gexam_live_name_key
  on public.studyos_group_exam_sessions (group_id, course_norm, exam_date, kind) where deleted_at is null;
create index if not exists studyos_gexam_group_date_idx
  on public.studyos_group_exam_sessions (group_id, exam_date);
create index if not exists studyos_gexam_deleted_idx
  on public.studyos_group_exam_sessions (group_id, deleted_at) where deleted_at is not null;

create table if not exists public.studyos_group_catalog_overrides (
  id text primary key constraint studyos_gover_id_shape check (id ~ '^[A-Za-z0-9_-]{1,120}$'),
  group_id text not null references public.studyos_groups (id) on delete cascade,
  target_kind text not null constraint studyos_gover_kind check (target_kind in ('teacher', 'course', 'schedule_rule', 'contact')),
  target_id text not null constraint studyos_gover_target_shape check (target_id ~ '^[A-Za-z0-9_.:-]{1,160}$'),
  target_label text not null default '' constraint studyos_gover_label_len check (char_length(target_label) <= 160),
  fields jsonb not null default '{}'::jsonb constraint studyos_gover_fields_object check (jsonb_typeof(fields) = 'object'),
  version integer not null default 1,
  created_by text not null,
  created_by_name text not null default '',
  updated_by text not null,
  updated_by_name text not null default '',
  deleted_at timestamptz,
  deleted_by text,
  deleted_by_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists studyos_gover_live_key
  on public.studyos_group_catalog_overrides (group_id, target_kind, target_id) where deleted_at is null;
create index if not exists studyos_gover_deleted_idx
  on public.studyos_group_catalog_overrides (group_id, deleted_at) where deleted_at is not null;

-- Cronologia condivisa: chi ha cambiato cosa, com'era prima e com'è dopo. La scrivono solo le funzioni.
create table if not exists public.studyos_group_history (
  id bigint generated always as identity primary key,
  group_id text not null references public.studyos_groups (id) on delete cascade,
  record_kind text not null constraint studyos_ghist_kind check (record_kind in ('exam_session', 'catalog_override')),
  record_id text not null,
  action text not null constraint studyos_ghist_action check (action in ('create', 'update', 'delete', 'restore')),
  version integer not null,
  before jsonb,
  after jsonb,
  changed_fields text[] not null default '{}',
  actor_user_id text not null,
  actor_name text not null default '',
  changed_at timestamptz not null default now()
);

create index if not exists studyos_ghist_group_idx on public.studyos_group_history (group_id, changed_at desc);
create index if not exists studyos_ghist_record_idx on public.studyos_group_history (record_kind, record_id, changed_at desc);
create index if not exists studyos_ghist_actor_idx on public.studyos_group_history (group_id, actor_user_id, changed_at desc);

-- Timbro del server (updated_at = now()) come le altre tabelle dei gruppi.
drop trigger if exists studyos_gexam_stamp on public.studyos_group_exam_sessions;
create trigger studyos_gexam_stamp
  before insert or update on public.studyos_group_exam_sessions
  for each row execute function public.studyos_group_stamp();
drop trigger if exists studyos_gover_stamp on public.studyos_group_catalog_overrides;
create trigger studyos_gover_stamp
  before insert or update on public.studyos_group_catalog_overrides
  for each row execute function public.studyos_group_stamp();

-- ---------------------------------------------------------------------------------------------
-- Copie per gli agenti: ogni testo scritto dai membri che lo snapshot del connettore restituisce ha accanto la sua
-- copia già oscurata (spec §9.3: nessun indirizzo nei testi dei membri, nemmeno @unimi.it; gli @unimi.it restano
-- solo nei campi email, value, url e website delle correzioni). Le scrive un trigger BEFORE INSERT OR UPDATE a ogni
-- scrittura (funzioni, ripristini, scritture dirette dal SQL Editor): lo snapshot le legge e non oscura nulla, così
-- il suo tempo dipende dal numero di righe e dalla lunghezza delle copie, non dal lavoro di oscuramento (che si fa
-- una volta, alla scrittura, e costa secondo il contenuto). agent_rule = studyos_email_rule_version()
-- con cui sono state calcolate. Le copie stanno nella stessa riga e si leggono con la stessa RLS: i membri vedono
-- già il testo intero, la copia ne è solo una versione con meno informazioni (l'app non la usa). Le funzioni di
-- scrittura le tolgono dalle righe che restituiscono e dalla cronologia (studyos_without_agent_copies).
-- La cronologia non ha copie: lo snapshot non la restituisce.
-- ---------------------------------------------------------------------------------------------

alter table public.studyos_group_exam_sessions
  add column if not exists agent_course_name text,
  add column if not exists agent_course_norm text,
  add column if not exists agent_course_key text,
  add column if not exists agent_label text,
  add column if not exists agent_room text,
  add column if not exists agent_notes text,
  add column if not exists agent_created_by_name text,
  add column if not exists agent_updated_by_name text,
  add column if not exists agent_deleted_by_name text,
  add column if not exists agent_rule integer;

alter table public.studyos_group_catalog_overrides
  add column if not exists agent_target_label text,
  add column if not exists agent_fields jsonb,
  add column if not exists agent_created_by_name text,
  add column if not exists agent_updated_by_name text,
  add column if not exists agent_deleted_by_name text,
  add column if not exists agent_rule integer;

-- Mai un errore per il contenuto: studyos_hide_emails e studyos_agent_link danno «[email nascosta]» o null. Se
-- comunque qualcosa fallisse, la scrittura passa con le copie vuote (null) e agent_rule null: lo snapshot dà il
-- segnaposto al loro posto (mai il testo intero) e il prossimo aggiornamento le ricalcola. course_norm e course_key
-- per gli agenti vengono dal nome già oscurato (senza «@» restano quelli salvati).
create or replace function public.studyos_gexam_agent_copy()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  new.agent_course_name := public.studyos_hide_emails(left(new.course_name, 200));
  new.agent_course_norm := case when new.agent_course_name is not distinct from new.course_name then new.course_norm
    else public.studyos_course_norm(new.agent_course_name) end;
  new.agent_course_key := case when new.course_key like 'barb:%' or new.agent_course_name is not distinct from new.course_name
    then new.course_key else 'nome:' || public.studyos_course_norm(new.agent_course_name) end;
  new.agent_label := public.studyos_hide_emails(left(new.label, 200));
  new.agent_room := public.studyos_hide_emails(left(new.room, 200));
  new.agent_notes := public.studyos_hide_emails(left(new.notes, 2000));
  new.agent_created_by_name := public.studyos_hide_emails(left(new.created_by_name, 200));
  new.agent_updated_by_name := public.studyos_hide_emails(left(new.updated_by_name, 200));
  new.agent_deleted_by_name := public.studyos_hide_emails(left(new.deleted_by_name, 200));
  new.agent_rule := public.studyos_email_rule_version();
  return new;
exception when others then
  new.agent_course_name := null;
  new.agent_course_norm := null;
  new.agent_course_key := null;
  new.agent_label := null;
  new.agent_room := null;
  new.agent_notes := null;
  new.agent_created_by_name := null;
  new.agent_updated_by_name := null;
  new.agent_deleted_by_name := null;
  new.agent_rule := null;
  return new;
end;
$$;

-- Campi di una correzione: solo i valori di testo; email e value tengono gli @unimi.it, url e website passano da
-- studyos_agent_link (un link che non arriva agli agenti diventa «[email nascosta]»: la chiave resta, così il valore
-- effettivo per l'agente non torna quello del catalogo ufficiale), gli altri campi nascondono tutto.
create or replace function public.studyos_gover_agent_copy()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  new.agent_target_label := public.studyos_hide_emails(left(new.target_label, 200));
  new.agent_fields := coalesce((
    select jsonb_object_agg(e.key, case when e.key in ('url', 'website')
        then coalesce(public.studyos_agent_link(left(e.value #>> '{}', 1000)), '[email nascosta]')
        else public.studyos_hide_emails(left(e.value #>> '{}', 1000), e.key in ('email', 'value')) end)
    from jsonb_each(case when jsonb_typeof(new.fields) = 'object' then new.fields else '{}'::jsonb end) as e
    where jsonb_typeof(e.value) = 'string'), '{}'::jsonb);
  new.agent_created_by_name := public.studyos_hide_emails(left(new.created_by_name, 200));
  new.agent_updated_by_name := public.studyos_hide_emails(left(new.updated_by_name, 200));
  new.agent_deleted_by_name := public.studyos_hide_emails(left(new.deleted_by_name, 200));
  new.agent_rule := public.studyos_email_rule_version();
  return new;
exception when others then
  new.agent_target_label := null;
  new.agent_fields := null;
  new.agent_created_by_name := null;
  new.agent_updated_by_name := null;
  new.agent_deleted_by_name := null;
  new.agent_rule := null;
  return new;
end;
$$;

revoke all on function public.studyos_gexam_agent_copy() from public, anon, authenticated;
revoke all on function public.studyos_gover_agent_copy() from public, anon, authenticated;

drop trigger if exists studyos_gexam_agent_copy on public.studyos_group_exam_sessions;
create trigger studyos_gexam_agent_copy
  before insert or update on public.studyos_group_exam_sessions
  for each row execute function public.studyos_gexam_agent_copy();
drop trigger if exists studyos_gover_agent_copy on public.studyos_group_catalog_overrides;
create trigger studyos_gover_agent_copy
  before insert or update on public.studyos_group_catalog_overrides
  for each row execute function public.studyos_gover_agent_copy();

-- Aggiornamento: le righe senza copie, o con copie di un'altra versione della regola, si ricalcolano una volta sola
-- (rieseguire lo script non tocca le righe già alla versione attuale: 0 righe). Il timbro updated_at e la versione non
-- cambiano: il contenuto per l'app è lo stesso (il trigger del timbro resta spento solo dentro la funzione, nella
-- stessa transazione: se qualcosa fallisce torna acceso con il resto). Restituisce le righe ricalcolate.
create or replace function public.studyos_agent_copies_refresh()
returns integer
language plpgsql
set search_path = pg_catalog
as $$
declare
  v_sessions integer := 0;
  v_overrides integer := 0;
begin
  if exists (select 1 from public.studyos_group_exam_sessions
             where agent_rule is distinct from public.studyos_email_rule_version()) then
    alter table public.studyos_group_exam_sessions disable trigger studyos_gexam_stamp;
    update public.studyos_group_exam_sessions set agent_rule = null
      where agent_rule is distinct from public.studyos_email_rule_version();
    get diagnostics v_sessions = row_count;
    alter table public.studyos_group_exam_sessions enable trigger studyos_gexam_stamp;
  end if;
  if exists (select 1 from public.studyos_group_catalog_overrides
             where agent_rule is distinct from public.studyos_email_rule_version()) then
    alter table public.studyos_group_catalog_overrides disable trigger studyos_gover_stamp;
    update public.studyos_group_catalog_overrides set agent_rule = null
      where agent_rule is distinct from public.studyos_email_rule_version();
    get diagnostics v_overrides = row_count;
    alter table public.studyos_group_catalog_overrides enable trigger studyos_gover_stamp;
  end if;
  return v_sessions + v_overrides;
end;
$$;

revoke all on function public.studyos_agent_copies_refresh() from public, anon, authenticated;

do $$
begin
  perform public.studyos_agent_copies_refresh();
end $$;

-- ---------------------------------------------------------------------------------------------
-- RLS: i membri leggono; nessuno scrive direttamente (solo le funzioni security definer).
-- ---------------------------------------------------------------------------------------------

alter table public.studyos_group_exam_sessions enable row level security;
alter table public.studyos_group_catalog_overrides enable row level security;
alter table public.studyos_group_history enable row level security;

revoke all on table public.studyos_group_exam_sessions from public, anon, authenticated;
revoke all on table public.studyos_group_catalog_overrides from public, anon, authenticated;
revoke all on table public.studyos_group_history from public, anon, authenticated;
grant select on table public.studyos_group_exam_sessions to authenticated;
grant select on table public.studyos_group_catalog_overrides to authenticated;
grant select on table public.studyos_group_history to authenticated;

drop policy if exists studyos_gexam_select on public.studyos_group_exam_sessions;
create policy studyos_gexam_select on public.studyos_group_exam_sessions for select to authenticated
  using (public.studyos_is_group_member(group_id));
drop policy if exists studyos_gover_select on public.studyos_group_catalog_overrides;
create policy studyos_gover_select on public.studyos_group_catalog_overrides for select to authenticated
  using (public.studyos_is_group_member(group_id));
drop policy if exists studyos_ghist_select on public.studyos_group_history;
create policy studyos_ghist_select on public.studyos_group_history for select to authenticated
  using (public.studyos_is_group_member(group_id));

-- ---------------------------------------------------------------------------------------------
-- Controllo dei campi
-- ---------------------------------------------------------------------------------------------

-- { ok: true, value: {...} } con i campi puliti, oppure { ok: false, field, message }.
create or replace function public.studyos_exam_session_clean(p_fields jsonb)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_key text;
  v_course_id text;
  v_name text;
  v_norm text;
  v_date date;
  v_kind text;
  v_label text;
  v_time text;
  v_room text;
  v_notes text;
  v_opens date;
  v_closes date;
  v_barb text;
  v_source text;
begin
  if jsonb_typeof(p_fields) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'field', 'fields', 'message', 'Dati dell''appello mancanti.');
  end if;
  for v_key in select jsonb_object_keys(p_fields) loop
    if v_key not in ('courseId', 'courseName', 'date', 'kind', 'label', 'time', 'room', 'notes',
                     'registrationOpens', 'registrationCloses', 'barbSessionId', 'source') then
      return jsonb_build_object('ok', false, 'field', v_key, 'message', 'Campo non previsto.');
    end if;
    if jsonb_typeof(p_fields -> v_key) not in ('string', 'null') then
      return jsonb_build_object('ok', false, 'field', v_key, 'message', 'Valore non valido.');
    end if;
  end loop;

  v_course_id := nullif(btrim(coalesce(p_fields ->> 'courseId', '')), '');
  v_name := btrim(regexp_replace(coalesce(p_fields ->> 'courseName', ''), '\s+', ' ', 'g'));
  v_kind := coalesce(p_fields ->> 'kind', '');
  v_label := btrim(coalesce(p_fields ->> 'label', ''));
  v_time := nullif(btrim(coalesce(p_fields ->> 'time', '')), '');
  v_room := btrim(coalesce(p_fields ->> 'room', ''));
  v_notes := btrim(coalesce(p_fields ->> 'notes', ''));
  v_barb := nullif(btrim(coalesce(p_fields ->> 'barbSessionId', '')), '');
  v_source := coalesce(nullif(p_fields ->> 'source', ''), 'member');

  if v_course_id is not null and v_course_id !~ '^[A-Za-z0-9_.:-]{1,120}$' then
    return jsonb_build_object('ok', false, 'field', 'courseId', 'message', 'Corso non valido.');
  end if;
  if char_length(v_name) < 2 or char_length(v_name) > 160 then
    return jsonb_build_object('ok', false, 'field', 'courseName', 'message', 'Scrivi il nome del corso (da 2 a 160 caratteri).');
  end if;
  v_norm := public.studyos_course_norm(v_name);
  if v_norm = '' then
    return jsonb_build_object('ok', false, 'field', 'courseName', 'message', 'Scrivi il nome del corso con lettere o cifre.');
  end if;
  v_date := public.studyos_try_date(p_fields ->> 'date');
  if v_date is null or v_date < date '2000-01-01' or v_date > date '2100-12-31' then
    return jsonb_build_object('ok', false, 'field', 'date', 'message', 'Data non valida: usa AAAA-MM-GG.');
  end if;
  if v_kind not in ('appello', 'preappello', 'prova_in_itinere', 'scritto', 'orale', 'laboratorio', 'altro') then
    return jsonb_build_object('ok', false, 'field', 'kind', 'message', 'Tipo di prova non valido.');
  end if;
  if char_length(v_label) > 80 then
    return jsonb_build_object('ok', false, 'field', 'label', 'message', 'Etichetta troppo lunga (massimo 80 caratteri).');
  end if;
  if v_time is not null and v_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    return jsonb_build_object('ok', false, 'field', 'time', 'message', 'Ora non valida: usa HH:MM.');
  end if;
  if char_length(v_room) > 120 then
    return jsonb_build_object('ok', false, 'field', 'room', 'message', 'Aula troppo lunga (massimo 120 caratteri).');
  end if;
  if char_length(v_notes) > 1000 then
    return jsonb_build_object('ok', false, 'field', 'notes', 'message', 'Note troppo lunghe (massimo 1000 caratteri).');
  end if;
  if nullif(p_fields ->> 'registrationOpens', '') is not null then
    v_opens := public.studyos_try_date(p_fields ->> 'registrationOpens');
    if v_opens is null then
      return jsonb_build_object('ok', false, 'field', 'registrationOpens', 'message', 'Data di apertura iscrizioni non valida.');
    end if;
  end if;
  if nullif(p_fields ->> 'registrationCloses', '') is not null then
    v_closes := public.studyos_try_date(p_fields ->> 'registrationCloses');
    if v_closes is null then
      return jsonb_build_object('ok', false, 'field', 'registrationCloses', 'message', 'Data di chiusura iscrizioni non valida.');
    end if;
  end if;
  if v_opens is not null and v_closes is not null and v_opens > v_closes then
    return jsonb_build_object('ok', false, 'field', 'registrationCloses', 'message', 'La chiusura delle iscrizioni viene prima dell''apertura.');
  end if;
  if v_barb is not null and v_barb !~ '^[A-Za-z0-9_.:-]{1,160}$' then
    return jsonb_build_object('ok', false, 'field', 'barbSessionId', 'message', 'Appello ufficiale non valido.');
  end if;
  if v_source not in ('member', 'barb') then
    return jsonb_build_object('ok', false, 'field', 'source', 'message', 'Origine non valida.');
  end if;
  if v_source = 'barb' and (v_barb is null or v_course_id is null) then
    return jsonb_build_object('ok', false, 'field', 'source', 'message', 'Un appello dal catalogo ha bisogno del corso e dell''appello ufficiale.');
  end if;

  return jsonb_build_object('ok', true, 'value', jsonb_build_object(
    'course_key', case when v_course_id is not null then 'barb:' || v_course_id else 'nome:' || v_norm end,
    'course_id', v_course_id,
    'course_name', v_name,
    'course_norm', v_norm,
    'exam_date', to_char(v_date, 'YYYY-MM-DD'),
    'kind', v_kind,
    'label', v_label,
    'exam_time', v_time,
    'room', v_room,
    'notes', v_notes,
    'registration_opens', to_char(v_opens, 'YYYY-MM-DD'),
    'registration_closes', to_char(v_closes, 'YYYY-MM-DD'),
    'barb_session_id', v_barb,
    'source', v_source
  ));
end;
$$;

-- Campi permessi per tipo di correzione; testi brevi; email solo @unimi.it.
create or replace function public.studyos_catalog_override_clean(p_kind text, p_fields jsonb)
returns jsonb
language plpgsql
immutable
set search_path = public
as $$
declare
  v_key text;
  v_value text;
  v_out jsonb := '{}'::jsonb;
  v_allowed text[];
  v_max integer;
begin
  v_allowed := case p_kind
    when 'teacher' then array['officeHours', 'officeHoursPlace', 'office', 'phone', 'email', 'website', 'note']
    when 'course' then array['room', 'building', 'site', 'lessonTimes', 'note']
    when 'schedule_rule' then array['room', 'building', 'site', 'note']
    when 'contact' then array['label', 'value', 'url', 'note']
    else null
  end;
  if v_allowed is null then
    return jsonb_build_object('ok', false, 'field', 'targetKind', 'message', 'Tipo di correzione non valido.');
  end if;
  if jsonb_typeof(p_fields) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'field', 'fields', 'message', 'Correzioni mancanti.');
  end if;
  for v_key in select jsonb_object_keys(p_fields) loop
    if not (v_key = any (v_allowed)) then
      return jsonb_build_object('ok', false, 'field', v_key, 'message', 'Campo non previsto per questa correzione.');
    end if;
    if jsonb_typeof(p_fields -> v_key) = 'null' then
      continue;
    end if;
    if jsonb_typeof(p_fields -> v_key) <> 'string' then
      return jsonb_build_object('ok', false, 'field', v_key, 'message', 'Valore non valido.');
    end if;
    -- url e website sono link: «%40» nel percorso (Teams, Google Calendar) resta com'è.
    v_value := btrim(regexp_replace(public.studyos_email_normalize(p_fields ->> v_key, v_key in ('url', 'website')), '\s+', ' ', 'g'));
    if v_value = '' then
      continue;
    end if;
    v_max := case v_key when 'phone' then 40 when 'note' then 500 when 'officeHours' then 300
      when 'lessonTimes' then 300 when 'value' then 300 when 'url' then 300 when 'website' then 300 else 160 end;
    if char_length(v_value) > v_max then
      return jsonb_build_object('ok', false, 'field', v_key, 'message', format('Testo troppo lungo (massimo %s caratteri).', v_max));
    end if;
    if v_key = 'email' then
      v_value := lower(v_value collate "C");
      if v_value !~ '^[a-z0-9._+-]+@unimi\.it$' then
        return jsonb_build_object('ok', false, 'field', 'email', 'message', 'Solo indirizzi istituzionali che finiscono con @unimi.it.');
      end if;
    elsif v_key = 'phone' and v_value !~ '^[0-9 +()./-]{3,40}$' then
      return jsonb_build_object('ok', false, 'field', 'phone', 'message', 'Numero di telefono non valido.');
    elsif v_key in ('website', 'url') and v_value !~* '^(https?://|mailto:)[^\s<>"]+$' then
      return jsonb_build_object('ok', false, 'field', v_key, 'message', 'Indirizzo non valido: deve iniziare con https:// o mailto:.');
    elsif v_key = 'website' and v_value ~* '^mailto:' then
      return jsonb_build_object('ok', false, 'field', 'website', 'message', 'Il sito deve iniziare con https://.');
    end if;
    if not public.studyos_only_unimi_emails(v_value, v_key in ('url', 'website')) then
      return jsonb_build_object('ok', false, 'field', v_key, 'message', 'Solo indirizzi istituzionali che finiscono con @unimi.it.');
    end if;
    v_out := v_out || jsonb_build_object(v_key, v_value);
  end loop;
  if v_out = '{}'::jsonb then
    return jsonb_build_object('ok', false, 'field', 'fields', 'message', 'Scrivi almeno una correzione.');
  end if;
  return jsonb_build_object('ok', true, 'value', v_out);
end;
$$;

-- Solo save_group_catalog_override (definer) la chiama: chiusa a tutti gli altri.
revoke all on function public.studyos_catalog_override_clean(text, jsonb) from public, anon, authenticated;

-- Campi cambiati tra due righe di un appello (nomi dei campi del client).
create or replace function public.studyos_exam_session_changes(p_old jsonb, p_new jsonb)
returns text[]
language sql
immutable
set search_path = pg_catalog
as $$
  select coalesce(array_agg(x.name order by x.ord), '{}') from (
    select f.ord, f.name
    from (values
      -- Il collegamento al catalogo ufficiale (course_id, barb_session_id, source) conta come cambio del corso.
      (1, 'course', array['course_key', 'course_name', 'course_id', 'barb_session_id', 'source']),
      (2, 'date', array['exam_date']),
      (3, 'kind', array['kind']),
      (4, 'label', array['label']),
      (5, 'time', array['exam_time']),
      (6, 'room', array['room']),
      (7, 'notes', array['notes']),
      (8, 'registrationOpens', array['registration_opens']),
      (9, 'registrationCloses', array['registration_closes'])
    ) as f (ord, name, cols)
    where exists (select 1 from unnest(f.cols) as c (col) where (p_old -> c.col) is distinct from (p_new -> c.col))
    union all
    select 10, 'deleted'
    where ((p_old ->> 'deleted_at') is null) is distinct from ((p_new ->> 'deleted_at') is null)
  ) as x
$$;

create or replace function public.studyos_catalog_override_changes(p_old jsonb, p_new jsonb)
returns text[]
language sql
immutable
set search_path = pg_catalog
as $$
  select coalesce(array_agg(x.name order by x.name), '{}') from (
    select k.key as name
    from (
      select jsonb_object_keys(coalesce(p_old -> 'fields', '{}'::jsonb)) as key
      union
      select jsonb_object_keys(coalesce(p_new -> 'fields', '{}'::jsonb))
    ) as k
    where (p_old -> 'fields' -> k.key) is distinct from (p_new -> 'fields' -> k.key)
    union all
    select 'targetLabel' where (p_old -> 'target_label') is distinct from (p_new -> 'target_label')
    union all
    select 'deleted' where ((p_old ->> 'deleted_at') is null) is distinct from ((p_new ->> 'deleted_at') is null)
  ) as x
$$;

-- ---------------------------------------------------------------------------------------------
-- Funzioni interne (nessun grant)
-- ---------------------------------------------------------------------------------------------

-- Nome del membro nel gruppo; null se chi chiama non è membro.
create or replace function public.studyos_group_member_name(p_group_id text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select left(coalesce(nullif(btrim(m.display_name), ''), 'Un membro'), 80)
  from public.studyos_group_members as m
  where m.group_id = p_group_id and m.user_id = auth.uid()::text
$$;

-- Prima di ogni scrittura: una per volta nel gruppo, tetto di 60 modifiche l'ora per membro,
-- pulizia di eliminati vecchi (180 giorni) e cronologia vecchia (365 giorni). true = si può scrivere.
create or replace function public.studyos_group_write_gate(p_group_id text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtext('studyos-group-write:' || p_group_id));
  if (select count(*) from public.studyos_group_history
      where group_id = p_group_id and actor_user_id = auth.uid()::text
        and changed_at > now() - interval '1 hour') >= 60 then
    return false;
  end if;
  delete from public.studyos_group_exam_sessions
    where group_id = p_group_id and deleted_at < now() - interval '180 days';
  delete from public.studyos_group_catalog_overrides
    where group_id = p_group_id and deleted_at < now() - interval '180 days';
  delete from public.studyos_group_history
    where group_id = p_group_id and changed_at < now() - interval '365 days';
  return true;
end;
$$;

create or replace function public.studyos_group_history_write(
  p_group_id text, p_kind text, p_record_id text, p_action text, p_version integer,
  p_before jsonb, p_after jsonb, p_changed text[], p_actor_name text)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.studyos_group_history
    (group_id, record_kind, record_id, action, version, before, after, changed_fields, actor_user_id, actor_name)
  values (p_group_id, p_kind, p_record_id, p_action, p_version,
    public.studyos_without_agent_copies(p_before), public.studyos_without_agent_copies(p_after),
    coalesce(p_changed, '{}'), auth.uid()::text, p_actor_name)
$$;

create or replace function public.studyos_exam_session_title(p_row jsonb)
returns text
language sql
immutable
set search_path = public
as $$
  select left(public.studyos_exam_kind_label(p_row ->> 'kind') || ' ' || (p_row ->> 'course_name')
    || ' del ' || to_char((p_row ->> 'exam_date')::date, 'DD/MM/YYYY'), 200)
$$;

create or replace function public.studyos_group_activity_write(p_group_id text, p_actor_name text, p_text text)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.studyos_group_activity (id, group_id, actor_display_name, text, actor_user_id)
  values ('activity-gexam-' || replace(gen_random_uuid()::text, '-', ''), p_group_id, p_actor_name,
    left(p_text, 300), auth.uid()::text)
$$;

-- Un altro appello vivo con stessa data, stesso tipo e stesso corso (chiave o nome).
create or replace function public.studyos_exam_session_twin(p_group_id text, p_value jsonb, p_except text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select to_jsonb(s) from public.studyos_group_exam_sessions as s
  where s.group_id = p_group_id and s.deleted_at is null
    and s.exam_date = (p_value ->> 'exam_date')::date and s.kind = p_value ->> 'kind'
    and (s.course_key = p_value ->> 'course_key' or s.course_norm = p_value ->> 'course_norm')
    and s.id is distinct from p_except
  order by s.created_at
  limit 1
$$;

revoke all on function public.studyos_group_member_name(text) from public, anon, authenticated;
revoke all on function public.studyos_group_write_gate(text) from public, anon, authenticated;
revoke all on function public.studyos_group_history_write(text, text, text, text, integer, jsonb, jsonb, text[], text) from public, anon, authenticated;
revoke all on function public.studyos_group_activity_write(text, text, text) from public, anon, authenticated;
revoke all on function public.studyos_exam_session_twin(text, jsonb, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- Appelli: creare, modificare, eliminare
-- ---------------------------------------------------------------------------------------------

-- p_expected_version null = nuovo appello con id p_id (scelto dal client; ripetere la stessa
-- creazione dopo una risposta persa restituisce ok con la riga già scritta). Altrimenti modifica
-- di p_id partendo da quella versione: `conflict` con la riga attuale se nel frattempo è cambiata.
-- p_fields contiene sempre l'appello intero (campi del client), non solo i campi cambiati.
create or replace function public.save_group_exam_session(
  p_group_id text, p_id text, p_expected_version integer, p_fields jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me text := auth.uid()::text;
  v_name text;
  v_clean jsonb;
  v_val jsonb;
  v_cur public.studyos_group_exam_sessions;
  v_row public.studyos_group_exam_sessions;
  v_twin jsonb;
  v_next jsonb;
  v_changed text[];
begin
  if v_me is null then
    return public.studyos_group_result('denied', null, 'Accedi con il tuo account.');
  end if;
  if p_id is null or p_id !~ '^[A-Za-z0-9_-]{1,120}$' then
    return public.studyos_group_result('invalid', null, 'Id dell''appello non valido.', 'id');
  end if;
  v_name := public.studyos_group_member_name(p_group_id);
  if v_name is null then
    return public.studyos_group_result('denied', null, 'Non fai parte di questo gruppo.');
  end if;
  v_clean := public.studyos_exam_session_clean(p_fields);
  if not (v_clean ->> 'ok')::boolean then
    return public.studyos_group_result('invalid', null, v_clean ->> 'message', v_clean ->> 'field');
  end if;
  v_val := v_clean -> 'value';
  if not public.studyos_group_write_gate(p_group_id) then
    return public.studyos_group_result('invalid', null, 'Troppe modifiche in un''ora: riprova più tardi.', 'rate');
  end if;

  select * into v_cur from public.studyos_group_exam_sessions where id = p_id for update;

  if p_expected_version is null then
    if found then
      if v_cur.group_id = p_group_id and v_cur.created_by = v_me and v_cur.version = 1 and v_cur.deleted_at is null then
        return public.studyos_group_result('ok', to_jsonb(v_cur));
      end if;
      return public.studyos_group_result('invalid', null, 'Id dell''appello già usato.', 'id');
    end if;
    v_twin := public.studyos_exam_session_twin(p_group_id, v_val, null);
    if v_twin is not null then
      return public.studyos_group_result('duplicate', v_twin, 'Questo appello c''è già nel gruppo.');
    end if;
    insert into public.studyos_group_exam_sessions (
      id, group_id, course_key, course_id, course_name, course_norm, exam_date, kind, label, exam_time,
      room, notes, registration_opens, registration_closes, barb_session_id, source, version,
      created_by, created_by_name, updated_by, updated_by_name)
    values (
      p_id, p_group_id, v_val ->> 'course_key', v_val ->> 'course_id', v_val ->> 'course_name', v_val ->> 'course_norm',
      (v_val ->> 'exam_date')::date, v_val ->> 'kind', v_val ->> 'label', v_val ->> 'exam_time',
      v_val ->> 'room', v_val ->> 'notes', (v_val ->> 'registration_opens')::date, (v_val ->> 'registration_closes')::date,
      v_val ->> 'barb_session_id', v_val ->> 'source', 1, v_me, v_name, v_me, v_name)
    returning * into v_row;
    perform public.studyos_group_history_write(p_group_id, 'exam_session', v_row.id, 'create', 1, null, to_jsonb(v_row), '{}', v_name);
    perform public.studyos_group_activity_write(p_group_id, v_name,
      'ha aggiunto l''appello «' || public.studyos_exam_session_title(to_jsonb(v_row)) || '»');
    return public.studyos_group_result('ok', to_jsonb(v_row));
  end if;

  if not found or v_cur.group_id <> p_group_id then
    return public.studyos_group_result('not_found', null, 'Appello non trovato.');
  end if;
  if v_cur.deleted_at is not null then
    return public.studyos_group_result('gone', to_jsonb(v_cur), 'Questo appello è stato eliminato.');
  end if;
  if v_cur.version <> p_expected_version then
    return public.studyos_group_result('conflict', to_jsonb(v_cur), 'Nel frattempo qualcuno ha modificato questo appello.');
  end if;
  v_next := to_jsonb(v_cur) || v_val;
  v_changed := public.studyos_exam_session_changes(to_jsonb(v_cur), v_next);
  if cardinality(v_changed) = 0 then
    return public.studyos_group_result('ok', to_jsonb(v_cur));
  end if;
  v_twin := public.studyos_exam_session_twin(p_group_id, v_val, p_id);
  if v_twin is not null then
    return public.studyos_group_result('duplicate', v_twin, 'Con questi dati l''appello c''è già nel gruppo.');
  end if;
  update public.studyos_group_exam_sessions set
    course_key = v_val ->> 'course_key', course_id = v_val ->> 'course_id', course_name = v_val ->> 'course_name',
    course_norm = v_val ->> 'course_norm', exam_date = (v_val ->> 'exam_date')::date, kind = v_val ->> 'kind',
    label = v_val ->> 'label', exam_time = v_val ->> 'exam_time', room = v_val ->> 'room', notes = v_val ->> 'notes',
    registration_opens = (v_val ->> 'registration_opens')::date,
    registration_closes = (v_val ->> 'registration_closes')::date,
    barb_session_id = v_val ->> 'barb_session_id', source = v_val ->> 'source',
    version = v_cur.version + 1, updated_by = v_me, updated_by_name = v_name
  where id = p_id
  returning * into v_row;
  perform public.studyos_group_history_write(p_group_id, 'exam_session', v_row.id, 'update', v_row.version,
    to_jsonb(v_cur), to_jsonb(v_row), v_changed, v_name);
  return public.studyos_group_result('ok', to_jsonb(v_row));
exception when unique_violation then
  return public.studyos_group_result('duplicate',
    public.studyos_exam_session_twin(p_group_id, v_val, p_id), 'Questo appello c''è già nel gruppo.');
end;
$$;

create or replace function public.delete_group_exam_session(p_id text, p_expected_version integer)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me text := auth.uid()::text;
  v_group text;
  v_name text;
  v_role text;
  v_cur public.studyos_group_exam_sessions;
  v_row public.studyos_group_exam_sessions;
begin
  if v_me is null then
    return public.studyos_group_result('denied', null, 'Accedi con il tuo account.');
  end if;
  select group_id into v_group from public.studyos_group_exam_sessions where id = p_id;
  v_name := case when v_group is null then null else public.studyos_group_member_name(v_group) end;
  if v_name is null then
    return public.studyos_group_result('not_found', null, 'Appello non trovato.');
  end if;
  if not public.studyos_group_write_gate(v_group) then
    return public.studyos_group_result('invalid', null, 'Troppe modifiche in un''ora: riprova più tardi.', 'rate');
  end if;
  select * into v_cur from public.studyos_group_exam_sessions where id = p_id for update;
  if not found then
    return public.studyos_group_result('not_found', null, 'Appello non trovato.');
  end if;
  if v_cur.deleted_at is not null then
    return public.studyos_group_result('gone', to_jsonb(v_cur), 'Questo appello era già stato eliminato.');
  end if;
  v_role := public.studyos_group_role(v_group);
  if v_cur.created_by <> v_me and coalesce(v_role, '') not in ('owner', 'admin') then
    return public.studyos_group_result('denied', to_jsonb(v_cur), 'Può eliminarlo solo chi l''ha aggiunto o chi gestisce il gruppo.');
  end if;
  if v_cur.version is distinct from p_expected_version then
    return public.studyos_group_result('conflict', to_jsonb(v_cur), 'Nel frattempo qualcuno ha modificato questo appello.');
  end if;
  update public.studyos_group_exam_sessions set
    deleted_at = now(), deleted_by = v_me, deleted_by_name = v_name,
    version = v_cur.version + 1, updated_by = v_me, updated_by_name = v_name
  where id = p_id
  returning * into v_row;
  perform public.studyos_group_history_write(v_group, 'exam_session', p_id, 'delete', v_row.version,
    to_jsonb(v_cur), to_jsonb(v_row), array['deleted'], v_name);
  perform public.studyos_group_activity_write(v_group, v_name,
    'ha eliminato l''appello «' || public.studyos_exam_session_title(to_jsonb(v_row)) || '»');
  return public.studyos_group_result('ok', to_jsonb(v_row));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Correzioni del gruppo al catalogo BARB (docenti, aule, ricevimento, contatti)
-- ---------------------------------------------------------------------------------------------

create or replace function public.save_group_catalog_override(
  p_group_id text, p_id text, p_expected_version integer, p_target_kind text, p_target_id text,
  p_target_label text, p_fields jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me text := auth.uid()::text;
  v_name text;
  v_clean jsonb;
  v_label text := left(btrim(public.studyos_email_normalize(p_target_label)), 160);
  v_cur public.studyos_group_catalog_overrides;
  v_row public.studyos_group_catalog_overrides;
  v_twin public.studyos_group_catalog_overrides;
  v_changed text[];
begin
  if v_me is null then
    return public.studyos_group_result('denied', null, 'Accedi con il tuo account.');
  end if;
  if p_id is null or p_id !~ '^[A-Za-z0-9_-]{1,120}$' then
    return public.studyos_group_result('invalid', null, 'Id della correzione non valido.', 'id');
  end if;
  if p_target_id is null or p_target_id !~ '^[A-Za-z0-9_.:-]{1,160}$' then
    return public.studyos_group_result('invalid', null, 'Elemento del catalogo non valido.', 'targetId');
  end if;
  v_name := public.studyos_group_member_name(p_group_id);
  if v_name is null then
    return public.studyos_group_result('denied', null, 'Non fai parte di questo gruppo.');
  end if;
  if not public.studyos_only_unimi_emails(v_label) then
    return public.studyos_group_result('invalid', null, 'Solo indirizzi istituzionali che finiscono con @unimi.it.', 'targetLabel');
  end if;
  v_clean := public.studyos_catalog_override_clean(p_target_kind, p_fields);
  if not (v_clean ->> 'ok')::boolean then
    return public.studyos_group_result('invalid', null, v_clean ->> 'message', v_clean ->> 'field');
  end if;
  if not public.studyos_group_write_gate(p_group_id) then
    return public.studyos_group_result('invalid', null, 'Troppe modifiche in un''ora: riprova più tardi.', 'rate');
  end if;

  select * into v_cur from public.studyos_group_catalog_overrides where id = p_id for update;

  if p_expected_version is null then
    if found then
      if v_cur.group_id = p_group_id and v_cur.created_by = v_me and v_cur.version = 1 and v_cur.deleted_at is null then
        return public.studyos_group_result('ok', to_jsonb(v_cur));
      end if;
      return public.studyos_group_result('invalid', null, 'Id della correzione già usato.', 'id');
    end if;
    select * into v_twin from public.studyos_group_catalog_overrides
      where group_id = p_group_id and target_kind = p_target_kind and target_id = p_target_id and deleted_at is null;
    if found then
      return public.studyos_group_result('duplicate', to_jsonb(v_twin), 'Il gruppo ha già una correzione per questo elemento: modificala.');
    end if;
    insert into public.studyos_group_catalog_overrides (
      id, group_id, target_kind, target_id, target_label, fields, version,
      created_by, created_by_name, updated_by, updated_by_name)
    values (p_id, p_group_id, p_target_kind, p_target_id, v_label, v_clean -> 'value', 1, v_me, v_name, v_me, v_name)
    returning * into v_row;
    perform public.studyos_group_history_write(p_group_id, 'catalog_override', v_row.id, 'create', 1, null, to_jsonb(v_row), '{}', v_name);
    return public.studyos_group_result('ok', to_jsonb(v_row));
  end if;

  if not found or v_cur.group_id <> p_group_id then
    return public.studyos_group_result('not_found', null, 'Correzione non trovata.');
  end if;
  if v_cur.deleted_at is not null then
    return public.studyos_group_result('gone', to_jsonb(v_cur), 'Questa correzione è stata eliminata.');
  end if;
  if v_cur.target_kind <> p_target_kind or v_cur.target_id <> p_target_id then
    return public.studyos_group_result('invalid', null, 'Una correzione non cambia elemento del catalogo.', 'targetId');
  end if;
  if v_cur.version <> p_expected_version then
    return public.studyos_group_result('conflict', to_jsonb(v_cur), 'Nel frattempo qualcuno ha modificato questa correzione.');
  end if;
  v_changed := public.studyos_catalog_override_changes(to_jsonb(v_cur),
    to_jsonb(v_cur) || jsonb_build_object('fields', v_clean -> 'value', 'target_label', v_label));
  if cardinality(v_changed) = 0 then
    return public.studyos_group_result('ok', to_jsonb(v_cur));
  end if;
  update public.studyos_group_catalog_overrides set
    fields = v_clean -> 'value', target_label = v_label,
    version = v_cur.version + 1, updated_by = v_me, updated_by_name = v_name
  where id = p_id
  returning * into v_row;
  perform public.studyos_group_history_write(p_group_id, 'catalog_override', v_row.id, 'update', v_row.version,
    to_jsonb(v_cur), to_jsonb(v_row), v_changed, v_name);
  return public.studyos_group_result('ok', to_jsonb(v_row));
exception when unique_violation then
  return public.studyos_group_result('duplicate', null, 'Il gruppo ha già una correzione per questo elemento: modificala.');
end;
$$;

create or replace function public.delete_group_catalog_override(p_id text, p_expected_version integer)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me text := auth.uid()::text;
  v_group text;
  v_name text;
  v_role text;
  v_cur public.studyos_group_catalog_overrides;
  v_row public.studyos_group_catalog_overrides;
begin
  if v_me is null then
    return public.studyos_group_result('denied', null, 'Accedi con il tuo account.');
  end if;
  select group_id into v_group from public.studyos_group_catalog_overrides where id = p_id;
  v_name := case when v_group is null then null else public.studyos_group_member_name(v_group) end;
  if v_name is null then
    return public.studyos_group_result('not_found', null, 'Correzione non trovata.');
  end if;
  if not public.studyos_group_write_gate(v_group) then
    return public.studyos_group_result('invalid', null, 'Troppe modifiche in un''ora: riprova più tardi.', 'rate');
  end if;
  select * into v_cur from public.studyos_group_catalog_overrides where id = p_id for update;
  if not found then
    return public.studyos_group_result('not_found', null, 'Correzione non trovata.');
  end if;
  if v_cur.deleted_at is not null then
    return public.studyos_group_result('gone', to_jsonb(v_cur), 'Questa correzione era già stata eliminata.');
  end if;
  v_role := public.studyos_group_role(v_group);
  if v_cur.created_by <> v_me and coalesce(v_role, '') not in ('owner', 'admin') then
    return public.studyos_group_result('denied', to_jsonb(v_cur), 'Può eliminarla solo chi l''ha scritta o chi gestisce il gruppo.');
  end if;
  if v_cur.version is distinct from p_expected_version then
    return public.studyos_group_result('conflict', to_jsonb(v_cur), 'Nel frattempo qualcuno ha modificato questa correzione.');
  end if;
  update public.studyos_group_catalog_overrides set
    deleted_at = now(), deleted_by = v_me, deleted_by_name = v_name,
    version = v_cur.version + 1, updated_by = v_me, updated_by_name = v_name
  where id = p_id
  returning * into v_row;
  perform public.studyos_group_history_write(v_group, 'catalog_override', p_id, 'delete', v_row.version,
    to_jsonb(v_cur), to_jsonb(v_row), array['deleted'], v_name);
  return public.studyos_group_result('ok', to_jsonb(v_row));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Ripristino dalla cronologia: la riga torna com'era prima della modifica scelta.
-- ---------------------------------------------------------------------------------------------

-- p_expected_version = versione attuale della riga vista da chi ripristina (conflict se è cambiata).
-- Una creazione non si ripristina (per togliere un appello si elimina). Un ripristino che
-- eliminerebbe di nuovo la riga vale come eliminazione: solo autore o chi gestisce il gruppo.
create or replace function public.restore_group_record(p_history_id bigint, p_expected_version integer)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me text := auth.uid()::text;
  v_hist public.studyos_group_history;
  v_name text;
  v_role text;
  v_b jsonb;
  v_s public.studyos_group_exam_sessions;
  v_s_row public.studyos_group_exam_sessions;
  v_o public.studyos_group_catalog_overrides;
  v_o_row public.studyos_group_catalog_overrides;
  v_twin jsonb;
  v_changed text[];
begin
  if v_me is null then
    return public.studyos_group_result('denied', null, 'Accedi con il tuo account.');
  end if;
  select * into v_hist from public.studyos_group_history where id = p_history_id;
  v_name := case when v_hist.id is null then null else public.studyos_group_member_name(v_hist.group_id) end;
  if v_name is null then
    return public.studyos_group_result('not_found', null, 'Modifica non trovata nella cronologia.');
  end if;
  v_b := v_hist.before;
  if v_b is null then
    return public.studyos_group_result('invalid', null, 'Un''aggiunta non si ripristina: per toglierla, elimina l''elemento.', 'historyId');
  end if;
  -- Lo stato salvato deve essere dello stesso gruppo e dello stesso elemento della voce.
  if (v_b ->> 'group_id') is distinct from v_hist.group_id or (v_b ->> 'id') is distinct from v_hist.record_id then
    return public.studyos_group_result('not_found', null, 'Modifica non trovata nella cronologia.');
  end if;
  if not public.studyos_group_write_gate(v_hist.group_id) then
    return public.studyos_group_result('invalid', null, 'Troppe modifiche in un''ora: riprova più tardi.', 'rate');
  end if;
  v_role := public.studyos_group_role(v_hist.group_id);

  if v_hist.record_kind = 'exam_session' then
    -- Solo la riga dello stesso gruppo della voce di cronologia: un id può tornare in un altro
    -- gruppo dopo la pulizia, e la sua cronologia vecchia non deve toccarlo.
    select * into v_s from public.studyos_group_exam_sessions
      where id = v_hist.record_id and group_id = v_hist.group_id for update;
    if not found then
      return public.studyos_group_result('gone', null, 'L''appello non c''è più: è stato tolto definitivamente.');
    end if;
    if v_s.version is distinct from p_expected_version then
      return public.studyos_group_result('conflict', to_jsonb(v_s), 'Nel frattempo qualcuno ha modificato questo appello.');
    end if;
    if (v_b ->> 'deleted_at') is not null and v_s.deleted_at is null
       and v_s.created_by <> v_me and coalesce(v_role, '') not in ('owner', 'admin') then
      return public.studyos_group_result('denied', to_jsonb(v_s), 'Può eliminarlo solo chi l''ha aggiunto o chi gestisce il gruppo.');
    end if;
    if (v_b ->> 'deleted_at') is null then
      v_twin := public.studyos_exam_session_twin(v_hist.group_id, v_b, v_s.id);
      if v_twin is not null then
        return public.studyos_group_result('duplicate', v_twin, 'Nel gruppo c''è già un appello uguale: non si può ripristinare.');
      end if;
    end if;
    v_changed := public.studyos_exam_session_changes(to_jsonb(v_s), v_b);
    if cardinality(v_changed) = 0 then
      return public.studyos_group_result('ok', to_jsonb(v_s));
    end if;
    update public.studyos_group_exam_sessions set
      course_key = v_b ->> 'course_key', course_id = v_b ->> 'course_id', course_name = v_b ->> 'course_name',
      course_norm = v_b ->> 'course_norm', exam_date = (v_b ->> 'exam_date')::date, kind = v_b ->> 'kind',
      label = v_b ->> 'label', exam_time = v_b ->> 'exam_time', room = v_b ->> 'room', notes = v_b ->> 'notes',
      registration_opens = (v_b ->> 'registration_opens')::date,
      registration_closes = (v_b ->> 'registration_closes')::date,
      barb_session_id = v_b ->> 'barb_session_id', source = v_b ->> 'source',
      -- Un ripristino che elimina scrive la data di adesso, non quella vecchia (la finestra di 180 giorni riparte).
      deleted_at = case when (v_b ->> 'deleted_at') is null then null else now() end,
      deleted_by = case when (v_b ->> 'deleted_at') is null then null else v_me end,
      deleted_by_name = case when (v_b ->> 'deleted_at') is null then null else v_name end,
      version = v_s.version + 1, updated_by = v_me, updated_by_name = v_name
    where id = v_s.id
    returning * into v_s_row;
    perform public.studyos_group_history_write(v_hist.group_id, 'exam_session', v_s.id, 'restore', v_s_row.version,
      to_jsonb(v_s), to_jsonb(v_s_row), v_changed, v_name);
    if v_s.deleted_at is not null and v_s_row.deleted_at is null then
      perform public.studyos_group_activity_write(v_hist.group_id, v_name,
        'ha ripristinato l''appello «' || public.studyos_exam_session_title(to_jsonb(v_s_row)) || '»');
    end if;
    return public.studyos_group_result('ok', to_jsonb(v_s_row));
  end if;

  select * into v_o from public.studyos_group_catalog_overrides
    where id = v_hist.record_id and group_id = v_hist.group_id for update;
  if not found then
    return public.studyos_group_result('gone', null, 'La correzione non c''è più: è stata tolta definitivamente.');
  end if;
  if v_o.version is distinct from p_expected_version then
    return public.studyos_group_result('conflict', to_jsonb(v_o), 'Nel frattempo qualcuno ha modificato questa correzione.');
  end if;
  if (v_b ->> 'deleted_at') is not null and v_o.deleted_at is null
     and v_o.created_by <> v_me and coalesce(v_role, '') not in ('owner', 'admin') then
    return public.studyos_group_result('denied', to_jsonb(v_o), 'Può eliminarla solo chi l''ha scritta o chi gestisce il gruppo.');
  end if;
  -- Una correzione vecchia con un indirizzo non istituzionale (etichetta o campi) non si rimette in vigore.
  if not public.studyos_only_unimi_emails(coalesce(v_b ->> 'target_label', ''))
     or not public.studyos_fields_only_unimi(v_b -> 'fields') then
    return public.studyos_group_result('invalid', null, 'Solo indirizzi istituzionali che finiscono con @unimi.it.', 'targetLabel');
  end if;
  if (v_b ->> 'deleted_at') is null and exists (
    select 1 from public.studyos_group_catalog_overrides
    where group_id = v_o.group_id and target_kind = v_o.target_kind and target_id = v_o.target_id
      and deleted_at is null and id <> v_o.id) then
    return public.studyos_group_result('duplicate', null, 'Il gruppo ha già un''altra correzione per questo elemento.');
  end if;
  v_changed := public.studyos_catalog_override_changes(to_jsonb(v_o), v_b);
  if cardinality(v_changed) = 0 then
    return public.studyos_group_result('ok', to_jsonb(v_o));
  end if;
  update public.studyos_group_catalog_overrides set
    fields = coalesce(v_b -> 'fields', '{}'::jsonb), target_label = coalesce(v_b ->> 'target_label', ''),
    deleted_at = case when (v_b ->> 'deleted_at') is null then null else now() end,
    deleted_by = case when (v_b ->> 'deleted_at') is null then null else v_me end,
    deleted_by_name = case when (v_b ->> 'deleted_at') is null then null else v_name end,
    version = v_o.version + 1, updated_by = v_me, updated_by_name = v_name
  where id = v_o.id
  returning * into v_o_row;
  perform public.studyos_group_history_write(v_hist.group_id, 'catalog_override', v_o.id, 'restore', v_o_row.version,
    to_jsonb(v_o), to_jsonb(v_o_row), v_changed, v_name);
  return public.studyos_group_result('ok', to_jsonb(v_o_row));
end;
$$;

revoke all on function public.save_group_exam_session(text, text, integer, jsonb) from public, anon;
revoke all on function public.delete_group_exam_session(text, integer) from public, anon;
revoke all on function public.save_group_catalog_override(text, text, integer, text, text, text, jsonb) from public, anon;
revoke all on function public.delete_group_catalog_override(text, integer) from public, anon;
revoke all on function public.restore_group_record(bigint, integer) from public, anon;
grant execute on function public.save_group_exam_session(text, text, integer, jsonb) to authenticated;
grant execute on function public.delete_group_exam_session(text, integer) to authenticated;
grant execute on function public.save_group_catalog_override(text, text, integer, text, text, text, jsonb) to authenticated;
grant execute on function public.delete_group_catalog_override(text, integer) to authenticated;
grant execute on function public.restore_group_record(bigint, integer) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- Connettore remoto degli agenti: sola lettura degli appelli e delle correzioni dei miei gruppi.
-- Usa studyos_agent_user di agent.sql (risolta quando si chiama: senza agent.sql nessuno la chiama).
-- Niente id degli account: solo nomi visibili, come nell'app.
-- ---------------------------------------------------------------------------------------------

create or replace function public.studyos_agent_group_snapshot(p_secret text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := public.studyos_agent_user(p_secret);
  v_me text;
begin
  if v_user is null then
    raise exception 'Collegamento dell''assistente non valido o revocato.' using errcode = '28000';
  end if;
  v_me := v_user::text;
  -- Spec §9.3: il testo scritto dai membri e i loro nomi arrivano agli agenti senza NESSUN indirizzo (nemmeno
  -- @unimi.it: un membro può averlo); gli @unimi.it restano solo nei campi email, value, url e website delle
  -- correzioni. Appelli e correzioni: si leggono le copie già oscurate alla scrittura (colonne agent_*, trigger
  -- studyos_gexam_agent_copy e studyos_gover_agent_copy), nessuna redazione qui: il tempo dipende dal numero
  -- di righe e dalla lunghezza delle copie. Una copia mancante (riga scritta con i trigger spenti) esce come
  -- «[email nascosta]», mai il testo.
  -- Solo gruppi con id di forma sicura (gli id li sceglie il client): gli altri non escono dal server.
  return jsonb_build_object(
    'groups', coalesce((
      -- I nomi dei gruppi (pochi) si oscurano qui: tagliati a 120 caratteri PRIMA di oscurarli, al confine di una
      -- parola, mai un pezzo di indirizzo (i nomi nuovi non superano 120: trigger studyos_groups_name_limit).
      select jsonb_agg(jsonb_build_object('id', g.id, 'name', public.studyos_hide_emails(
          public.studyos_cut_at_run(g.name, 120))) order by g.name, g.id)
      from (
        select x.id, x.name
        from public.studyos_groups as x
        join public.studyos_group_members as m on m.group_id = x.id and m.user_id = v_me
        where x.id ~ '^[A-Za-z0-9_-]{1,120}$'
        order by x.name, x.id
        limit 200
      ) as g), '[]'::jsonb),
    'sessions', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', s.id, 'group_id', s.group_id,
          'course_key', coalesce(s.agent_course_key, 'nome:email nascosta'),
          'course_id', s.course_id,
          'course_name', coalesce(s.agent_course_name, '[email nascosta]'),
          'course_norm', coalesce(s.agent_course_norm, 'email nascosta'),
          'exam_date', s.exam_date, 'kind', s.kind,
          'label', coalesce(s.agent_label, '[email nascosta]'),
          'exam_time', s.exam_time,
          'room', coalesce(s.agent_room, '[email nascosta]'),
          'notes', coalesce(s.agent_notes, '[email nascosta]'),
          'registration_opens', s.registration_opens, 'registration_closes', s.registration_closes,
          'barb_session_id', s.barb_session_id, 'source', s.source, 'version', s.version,
          'created_by_name', coalesce(s.agent_created_by_name, '[email nascosta]'),
          'updated_by_name', coalesce(s.agent_updated_by_name, '[email nascosta]'),
          'deleted_at', s.deleted_at,
          'deleted_by_name', case when s.deleted_by_name is null then null
            else coalesce(s.agent_deleted_by_name, '[email nascosta]') end,
          'created_at', s.created_at, 'updated_at', s.updated_at,
          'mine', s.created_by = v_me) order by s.exam_date, s.id)
      from (
        select * from public.studyos_group_exam_sessions
        where group_id in (select group_id from public.studyos_group_members where user_id = v_me)
          and group_id ~ '^[A-Za-z0-9_-]{1,120}$'
        order by exam_date desc, id
        limit 2000
      ) as s), '[]'::jsonb),
    'overrides', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', o.id, 'group_id', o.group_id, 'target_kind', o.target_kind, 'target_id', o.target_id,
          'target_label', coalesce(o.agent_target_label, '[email nascosta]'),
          -- Solo valori di testo (la funzione di scrittura non ne accetta altri); url e website già passati da
          -- studyos_agent_link. Senza copia: nessun campo.
          'fields', coalesce(o.agent_fields, '{}'::jsonb),
          'version', o.version,
          'created_by_name', coalesce(o.agent_created_by_name, '[email nascosta]'),
          'updated_by_name', coalesce(o.agent_updated_by_name, '[email nascosta]'),
          'deleted_at', o.deleted_at,
          'deleted_by_name', case when o.deleted_by_name is null then null
            else coalesce(o.agent_deleted_by_name, '[email nascosta]') end,
          'created_at', o.created_at, 'updated_at', o.updated_at,
          'mine', o.created_by = v_me) order by o.target_kind, o.target_id)
      from (
        select * from public.studyos_group_catalog_overrides
        where deleted_at is null
          and group_id ~ '^[A-Za-z0-9_-]{1,120}$'
          and group_id in (select group_id from public.studyos_group_members where user_id = v_me)
        order by target_kind, target_id
        limit 2000
      ) as o), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.studyos_agent_group_snapshot(text) from public;
grant execute on function public.studyos_agent_group_snapshot(text) to anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- Realtime: appelli e correzioni arrivano subito agli altri membri (la cronologia si legge a richiesta).
-- ---------------------------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'studyos_group_exam_sessions'
    ) then
      execute 'alter publication supabase_realtime add table public.studyos_group_exam_sessions';
    end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'studyos_group_catalog_overrides'
    ) then
      execute 'alter publication supabase_realtime add table public.studyos_group_catalog_overrides';
    end if;
  end if;
end $$;
