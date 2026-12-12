-- One selection commit covers the review, row sources and paid grid.
begin;
do $$
declare
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); missing uuid := gen_random_uuid();
  chat uuid; result jsonb; review uuid; old_id uuid; old_row uuid; old_time timestamptz; shape jsonb;
begin
  assert not has_function_privilege('anon','public.lock_tabular_write(uuid,jsonb)','execute');
  assert not has_function_privilege('authenticated','public.lock_tabular_write(uuid,jsonb)','execute');
  assert not has_function_privilege('anon','public.save_tabular_selection(uuid,timestamptz,jsonb,jsonb)','execute');
  assert not has_function_privilege('authenticated','public.save_tabular_selection(uuid,timestamptz,jsonb,jsonb)','execute');
  insert into public.documents(id) values(a),(b);
  set local role service_role;
  insert into public.chats default values returning id into chat;
  insert into public.chat_messages(chat_id,role,content) values
    (chat,'assistant','[{"type":"content","text":"ok"},{"schema_version":2}]') returning content into result;
  assert result='[{"type":"content","text":"ok","schema_version":1},{"schema_version":2}]'::jsonb;
  update public.chat_messages set content='"legacy"' where chat_id=chat returning content into result;
  assert result='"legacy"'::jsonb;
  result := public.save_tabular_selection(null,null,
    jsonb_build_object('document_ids',jsonb_build_array(a),'document_grouping','document',
                       'columns_config','[{"index":0}]'::jsonb),
    jsonb_build_array(jsonb_build_object('label','A','position',0,'document_id',a,'row_type','document','sources',jsonb_build_array(a))));
  review := (result->>'id')::uuid;
  old_time := (result->>'updated_at')::timestamptz;
  assert result#>>'{columns_config,0,schema_version}'='1';
  assert public.version_payload_objects('[{"schema_version":2}, "plain"]')='[{"schema_version":2},"plain"]'::jsonb;
  update public.tabular_cells set content='paid' where review_id=review returning id,row_id into strict old_id,old_row;
  begin
    perform public.save_tabular_selection(review,old_time,jsonb_build_object('title','broken','document_ids',jsonb_build_array(missing)),
      jsonb_build_array(jsonb_build_object('label','Missing','position',0,'row_type','folder','sources',jsonb_build_array(missing))));
    raise exception 'Missing source accepted';
  exception when foreign_key_violation then null;
  end;
  -- Stale clients must replan. Replaying the same input cannot resolve these conflicts.
  begin
    perform public.save_tabular_selection(review,old_time,'{"document_ids":[]}',null);
    raise exception 'Mismatched sources accepted';
  exception when sqlstate 'PT409' then assert sqlerrm = 'Review sources changed';
  end;
  begin
    perform public.claim_missing_tabular_cells(review,gen_random_uuid(),'[]',true);
    raise exception 'Stale generation accepted';
  exception when sqlstate 'PT409' then assert sqlerrm = 'Review generation changed';
  end;
  begin
    perform public.claim_missing_tabular_cells(review,null,
      jsonb_build_array(jsonb_build_object('row_id',old_row,'column_index',0)),true);
    raise exception 'Paid cell reclaimed';
  exception when sqlstate 'PT409' then assert sqlerrm = 'Review cells changed';
  end;
  assert (select title is null and updated_at=old_time from public.tabular_reviews where id=review);
  assert (select count(*)=1 from public.tabular_cells where id=old_id and content='paid');
  assert (select count(*)=1 from public.tabular_review_row_sources where row_id=old_row and document_id=a);
  result := public.save_tabular_selection(review,old_time,jsonb_build_object('document_ids',jsonb_build_array(a,b)),
    jsonb_build_array(jsonb_build_object('keep',old_row,'position',1),
      jsonb_build_object('label','B','position',0,'document_id',b,'row_type','document','sources',jsonb_build_array(b))));
  assert (select count(*)=2 from public.tabular_cells where review_id=review);
  assert (select count(*)=1 from public.tabular_cells where id=old_id and content='paid');
  begin
    perform public.save_tabular_selection(review,old_time,'{"document_ids":[]}','[]');
    raise exception 'Stale writer accepted';
  exception when sqlstate 'PT409' then assert sqlerrm = 'Review changed while editing';
  end;
  -- Legacy arrays, object keys and scalar strings represent the same reference.
  foreach shape in array array[jsonb_build_array(a,a,'bad'),jsonb_build_object(a::text,false),to_jsonb(a::text)] loop
    insert into public.tabular_reviews(document_ids) values(shape) returning id into review;
    perform public.backfill_tabular_sources(review);
    perform public.backfill_tabular_sources(review);
    update public.tabular_reviews set document_ids=jsonb_build_array(b) where id=review;
    assert (select count(*)=1 from public.tabular_review_rows where review_id=review);
    assert (select array_agg(document_id)=array[a] from public.org_item_document_ids('tabular_review',review));
    assert exists(select from public.document_referencing_items(a) where item_id=review);
    assert not exists(select from public.document_referencing_items(b) where item_id=review);
  end loop;
end;
$$;
rollback;
