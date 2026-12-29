import { createDb, seedHost, hostRpc, teamRpc, seedQuestion, asRole, expectError, HOST_ID, OTHER_USER_ID } from './db.mjs';
const db = await createDb(); await seedHost(db);
const q = await seedQuestion(db);
const host = await asRole(db,'authenticated',HOST_ID, async()=> (await db.query('select count(*)::int as n from public.questions')).rows[0]);
console.log('host select questions', host);
try { const r = await asRole(db,'authenticated',HOST_ID, async()=> { await db.query("insert into public.questions (prompt,type,options,correct_index,accepted_answers,time_limit_seconds,points) values ('New?','descriptive','[]',null,array['yes'],10,50)"); return (await db.query('select count(*)::int as n from public.questions')).rows[0]; }); console.log('host insert', r); } catch(e){ console.log('host insert ERR', e.message); }
try { await asRole(db,'anon','', async()=> db.query('select * from public.questions')); console.log('anon select unexpectedly ok'); } catch(e){ console.log('anon questions ->', e.message); }
try { const r = await asRole(db,'authenticated',OTHER_USER_ID, async()=> (await db.query('select count(*)::int as n from public.questions')).rows[0]); console.log('nonhost select questions', r); } catch(e){ console.log('nonhost select ERR', e.message); }
try { await asRole(db,'authenticated',OTHER_USER_ID, async()=> db.query("insert into public.questions (prompt,type,options,correct_index,accepted_answers,time_limit_seconds,points) values ('Hack?','descriptive','[]',null,array['yes'],10,50)")); console.log('nonhost insert unexpectedly ok'); } catch(e){ console.log('nonhost insert ->', e.message); }
try { const r = await asRole(db,'authenticated',OTHER_USER_ID, async()=> (await db.query("select public.get_host_state() as x")).rows[0]); console.log('nonhost get_host_state', r); } catch(e){ console.log('nonhost get_host_state ->', e.message); }
try { const r = await asRole(db,'anon','', async()=> (await db.query("select public.get_host_state() as x")).rows[0]); console.log('anon get_host_state', r); } catch(e){ console.log('anon get_host_state ->', e.message); }
try { const r = await asRole(db,'authenticated',HOST_ID, async()=> (await db.query("select public.is_host() as x")).rows[0]); console.log('host is_host', r); } catch(e){ console.log('ERR', e.message); }
await db.close();
