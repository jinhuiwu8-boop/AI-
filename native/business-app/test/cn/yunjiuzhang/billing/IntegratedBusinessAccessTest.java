package cn.yunjiuzhang.billing;

/** Network-free exact POST scope checks. UA is display capability only, not cloud authorization. */
public final class IntegratedBusinessAccessTest {
    private static int checked;
    private static void check(boolean value,String label){checked++;if(!value)throw new AssertionError(label);}
    public static void main(String[] args){
        OriginPolicy origin=OriginPolicy.fromBuildOrigin("https://billing.example");
        String[] added={"/api/returns","/api/app-recognition/text","/api/app-recognition/voice","/api/print-attempts"};
        check("YJZIntegrated/1".equals(BusinessAccess.INTEGRATED_UA_TOKEN),"Integrated UA capability token");
        for(String path:added){
            String target=origin.normalizedOrigin()+path;
            check(BusinessAccess.canRequest(true,true,true,origin,target,"POST"),"Explicit authenticated integrated path "+path);
            check(!BusinessAccess.canRequest(true,true,false,origin,target,"POST"),"W33 flag-off blocks added path");
            check(!BusinessAccess.canRequest(true,true,origin,target,"POST"),"Legacy method keeps W33 scope");
            check(!BusinessAccess.canRequest(false,true,true,origin,target,"POST"),"Integrated flag cannot bypass auth feature");
            check(!BusinessAccess.canRequest(true,false,true,origin,target,"POST"),"Integrated flag cannot bypass current claim");
            check(!BusinessAccess.canRequest(true,true,true,OriginPolicy.fromBuildOrigin(""),target,"POST"),"Missing trusted origin blocks path");
            for(String method:new String[]{"PUT","DELETE","PATCH","OPTIONS","post",null})
                check(!BusinessAccess.canRequest(true,true,true,origin,target,method),"Unapproved HTTP method blocked");
            for(String bad:new String[]{target+"/",target+"?",target+"?x=1",target+"#",target+"#x",target+"/reprint",target+"/claim",
                    target.replace("https:","http:"),target.replace("billing.example","billing.example.evil"),
                    target.replace("billing.example","billing.example:8443"),target.replace("https://","https://user@"),
                    target.replace("/api/","/api//"),target.replace("/api/","/api/x/../"),
                    target.replace("/api/","/%61pi/"),target.replace("/api/","/api%2f"),target.toUpperCase(java.util.Locale.ROOT),target+"\n"})
                check(!BusinessAccess.canRequest(true,true,true,origin,bad,"POST"),"Nonexact/foreign POST blocked");
        }
        for(String path:new String[]{"/api/edge/print/claim","/api/edge/print/ack","/api/devices","/api/print-attempts/abc/reprint",
                "/api/print-attempts/abc/paper","/api/app-access/claim","/api/app-access/revoke","/api/prices/save",
                "/api/prices/restore","/api/orders/abc/corrections","/api/customers","/api/products","/api/source-pairing/confirm"})
            check(!BusinessAccess.canRequest(true,true,true,origin,origin.normalizedOrigin()+path,"POST"),"No physical control, reprint or other mutation "+path);
        for(boolean integrated:new boolean[]{true,false}){
            check(BusinessAccess.canRequest(true,true,integrated,origin,origin.entryUrl(),"GET"),"Authorized workbench GET unchanged");
            check(BusinessAccess.canRequest(true,true,integrated,origin,origin.normalizedOrigin()+"/api/app/sales","POST"),"Existing sale POST unchanged");
            check(!BusinessAccess.canRequest(true,false,integrated,origin,origin.entryUrl(),"GET"),"Rechecking state blocks GET");
        }
        System.out.println("W39 integrated access checks passed: "+checked);
    }
}
