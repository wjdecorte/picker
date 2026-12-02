import test from 'node:test';
import assert from 'node:assert/strict';
import {proxy} from '../proxy.ts';
import {writeAllowed} from '../app/write-access.ts';
import {schedulerEnabled,schedulerTick} from '../app/scheduler.ts';

test('maintenance rejects every API mutation, including service-token writers, but leaves reads available',async()=>{
 const old={maintenance:process.env.PICKER_MAINTENANCE,key:process.env.RESULTS_SERVICE_KEY};
 try{
  process.env.PICKER_MAINTENANCE='true';process.env.RESULTS_SERVICE_KEY='fixture-secret';
  for(const method of ['POST','PUT','PATCH','DELETE']){
   const request=new Request('http://127.0.0.1:3000/api/__maintenance_probe',{method,headers:{authorization:'Bearer fixture-secret'}});
   const response=proxy(request);assert.equal(response.status,503);assert.equal(response.headers.get('retry-after'),'60');
   assert.equal(writeAllowed(request),false);
  }
  for(const method of ['GET','HEAD','OPTIONS'])assert.equal(proxy(new Request('http://127.0.0.1:3000/api/health',{method})),undefined);
  assert.equal(schedulerEnabled({NODE_ENV:'production',AUTO_PICKS:'true',PICKER_MAINTENANCE:'true'}),false);
  assert.equal(await schedulerTick(),null); // No database or generation request is made.
  process.env.PICKER_MAINTENANCE='false';assert.equal(proxy(new Request('http://127.0.0.1:3000/api/__maintenance_probe',{method:'POST'})),undefined);
  assert.equal(schedulerEnabled({NODE_ENV:'production',AUTO_PICKS:'true',PICKER_MAINTENANCE:'false'}),true);
 }finally{
  for(const [key,value] of Object.entries({PICKER_MAINTENANCE:old.maintenance,RESULTS_SERVICE_KEY:old.key})){
   if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
 }
});
