-- Local disposable fixture. Deleting the first page must not move the boundary.
begin;
do $$
declare
  actor uuid:=gen_random_uuid(); outsider uuid:=gen_random_uuid();
  ids uuid[]:=array['00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000003']::uuid[];
  i uuid; fn regprocedure;
begin
  insert into auth.users(id,email) values(actor,actor||'@example.test'),(outsider,outsider||'@example.test');
  foreach i in array ids loop
    insert into public.projects(id,user_id,name) values(i,actor,'Matter');
    insert into public.tabular_reviews(id,user_id,title) values(i,actor,'Matter');
    insert into public.documents(id,user_id) values(i,actor);
  end loop;
  insert into public.documents(user_id) values(outsider);
  insert into public.documents(user_id,library_kind) values(actor,'template');
  insert into public.projects(user_id,name) values(outsider,'Matter'),(actor,'Excluded');
  insert into public.tabular_reviews(user_id,title) values(outsider,'Matter'),(actor,'Excluded');
  assert (select array_agg(id order by id)=ids from public.get_library_document_ids(actor::text,'file',null,null,10,0,'personal'));
  assert (select array_agg(id order by id)=ids from public.get_project_ids_overview(actor::text,'','all','Matter',null,null,10,0,'personal'));
  assert (select array_agg(id order by id)=ids from public.get_tabular_review_ids_overview(actor::text,'',null,'all','Matter',10,0,'personal'));
  assert (select array_agg(id)=ids[1:1] from public.get_library_document_ids_after(actor::text,'file',null,null,1,null,'personal'));
  assert (select array_agg(id)=ids[1:1] from public.get_project_ids_overview_after(actor::text,'','all','Matter',null,null,1,null,'personal'));
  assert (select array_agg(id)=ids[1:1] from public.get_tabular_review_ids_overview_after(actor::text,'',null,'all','Matter',1,null,'personal'));
  delete from public.documents where id=ids[1];
  delete from public.projects where id=ids[1];
  delete from public.tabular_reviews where id=ids[1];
  -- Reproduce the skip with the previous protocol. All fixture timestamps tie.
  assert (select array_agg(id)=ids[3:3] from public.get_library_document_ids(actor::text,'file',null,null,10,1,'personal'));
  assert (select array_agg(id)=ids[2:3] from public.get_library_document_ids_after(actor::text,'file',null,null,10,ids[1],'personal'));
  assert (select array_agg(id)=ids[2:3] from public.get_project_ids_overview_after(actor::text,'','all','Matter',null,null,10,ids[1],'personal'));
  assert (select array_agg(id)=ids[2:3] from public.get_tabular_review_ids_overview_after(actor::text,'',null,'all','Matter',10,ids[1],'personal'));
  foreach fn in array array[
    'public.get_skill_ids_overview_after(text,text,text,text,text,text,text,text,integer,uuid,text)'::regprocedure,
    'public.get_library_document_ids_after(text,text,text,text,integer,uuid,text)'::regprocedure,
    'public.get_project_ids_overview_after(text,text,text,text,text,text,integer,uuid,text)'::regprocedure,
    'public.get_tabular_review_ids_overview_after(text,text,text,text,text,integer,uuid,text,text)'::regprocedure
  ] loop
    assert has_function_privilege('service_role',fn,'execute');
    assert not has_function_privilege('authenticated',fn,'execute');
    assert not has_function_privilege('anon',fn,'execute');
  end loop;
end;
$$;
rollback;

-- Why keep or retire an index? Inspect representative inner probes rather
-- than the opaque Function Scan that EXPLAIN prints for a PL/pgSQL RPC.
begin;
do $$
declare actor uuid:=gen_random_uuid(); outsider uuid:=gen_random_uuid();
  token uuid; plan json; old_rows integer; seek_rows integer;
begin
  insert into auth.users(id,email) values(actor,actor||'@example.test'),(outsider,outsider||'@example.test');
  insert into public.documents(user_id) select actor from generate_series(1,2000);
  insert into public.documents(user_id) select outsider from generate_series(1,4000);
  insert into public.document_versions(document_id,filename,version_number)
    select id,'Memo '||id||'.pdf',1 from public.documents where user_id in (actor,outsider);
  update public.documents d set current_version_id=v.id from public.document_versions v
    where v.document_id=d.id and d.user_id in (actor,outsider);
  insert into public.document_version_texts(version_id,source_revision,status,text_content)
    select v.id,v.text_revision,'ready','Clause '||v.id from public.document_versions v
      join public.documents d on d.id=v.document_id where d.user_id in (actor,outsider);
  analyze public.documents;
  analyze public.document_versions;
  analyze public.document_version_texts;

  select id into token from public.documents where user_id=actor order by id limit 1 offset 1799;
  execute 'explain (analyze, format json) select id from public.documents
      where user_id=$1 and project_id is null order by id limit 20 offset 1800' into plan using actor;
  old_rows:=(plan#>>'{0,Plan,Plans,0,Actual Rows}')::integer;
  execute 'explain (analyze, format json) select id from public.documents
      where user_id=$1 and project_id is null and id>$2 order by id limit 20' into plan using actor,token;
  seek_rows:=(plan#>>'{0,Plan,Plans,0,Actual Rows}')::integer;
  raise notice 'Rows read under Limit for page 91, offset % and seek %',old_rows,seek_rows;
  assert old_rows=1820 and seek_rows=20;
  assert plan::text like '%documents_library_user_seek_idx%','missing owner/seek index';
  execute $q$explain (analyze, format json) select d.id from public.documents d
      left join public.document_versions v on v.id=d.current_version_id and v.deleted_at is null
      where d.user_id=$1 and d.project_id is null and lower(coalesce(v.filename,'')) like '%memo%'
      order by d.id limit 20$q$ into plan using actor;
  assert plan::text not like '%document_versions_filename_trgm_idx%','recheck filename GIN before removal';
  execute $q$explain (analyze, format json) select d.id,t.text_content from public.documents d
      join public.document_versions v on v.id=d.current_version_id
      cross join lateral (
        select item.text_content from public.document_version_texts item
        where item.version_id=v.id and item.source_revision=v.text_revision and item.status='ready'
          and item.extractor_version=1 and lower(item.text_content) like '%clause%' offset 0
      ) t where d.user_id=$1 and d.project_id is null order by d.id limit 20$q$ into plan using actor;
  assert plan::text like '%document_version_texts_pkey%','text lookup should be per-version';
  assert plan::text not like '%document_version_texts_find_idx%','recheck text GIN before removal';
end;
$$;
rollback;
