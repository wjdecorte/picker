import type {NextRequest} from 'next/server';
import {maintenanceEnabled} from './app/maintenance';

export function proxy(request:NextRequest){
 if(maintenanceEnabled()&&!['GET','HEAD','OPTIONS'].includes(request.method)){
  return Response.json({error:'Picker is temporarily read-only for maintenance.'},{status:503,headers:{'Retry-After':'60','Cache-Control':'no-store'}});
 }
}
export const config={matcher:'/api/:path*'};
