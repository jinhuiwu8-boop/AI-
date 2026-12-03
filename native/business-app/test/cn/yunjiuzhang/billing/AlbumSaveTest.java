package cn.yunjiuzhang.billing;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.zip.CRC32;
import java.util.zip.DeflaterOutputStream;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;
import java.security.cert.Certificate;

/** Offline synthetic PNGs, fault-injected HTTPS/provider ports; no Android device or network. */
public final class AlbumSaveTest {
    private static int checked;
    private static final OriginPolicy ORIGIN = OriginPolicy.fromBuildOrigin("https://billing.example");
    private static final String ID = "12345678-1234-1234-abcd-123456789abc";
    private static final String COOKIE = "__Host-billing_app=" + repeat("a",64);
    private static final String TOP = ORIGIN.entryUrl();
    private static String repeat(String value, int length) {
        StringBuilder text = new StringBuilder(); for (int i=0;i<length;i++) text.append(value); return text.toString();
    }
    private static void check(boolean value, String label) {
        checked++; if (!value) throw new AssertionError(label);
    }
    private static String sha(byte[] bytes) throws Exception {
        StringBuilder result = new StringBuilder();
        for(byte value:MessageDigest.getInstance("SHA-256").digest(bytes)) result.append(String.format("%02x",value & 255));
        return result.toString();
    }
    private static String target(String digest) { return "https://billing.example/mobile-native/album/" + ID + "/" + digest; }
    private static AlbumPolicy.Document document(byte[] bytes) throws Exception {
        return AlbumPolicy.accept(ORIGIN, TOP, target(sha(bytes)), "GET",true,true,false,true);
    }
    private static void chunk(DataOutputStream out, String name, byte[] bytes) throws Exception {
        byte[] type=name.getBytes("US-ASCII"); CRC32 crc=new CRC32(); crc.update(type); crc.update(bytes);
        out.writeInt(bytes.length);out.write(type);out.write(bytes);out.writeInt((int)crc.getValue());
    }
    private static byte[] png() throws Exception {
        ByteArrayOutputStream result=new ByteArrayOutputStream(); DataOutputStream out=new DataOutputStream(result);
        out.write(new byte[]{(byte)137,80,78,71,13,10,26,10});
        chunk(out,"IHDR",new byte[]{0,0,0,1,0,0,0,1,8,6,0,0,0});
        ByteArrayOutputStream compressed=new ByteArrayOutputStream();
        try(DeflaterOutputStream zip=new DeflaterOutputStream(compressed)){zip.write(new byte[]{0,30,90,(byte)180,(byte)255});}
        chunk(out,"IDAT",compressed.toByteArray());chunk(out,"IEND",new byte[0]);return result.toByteArray();
    }
    private static final class Fixture implements AlbumSave.Source, AlbumSave.Store, AlbumSave.Authority {
        byte[] body;
        int status=200, opens, inserts, publishes, deletes, closes;
        long length=-1;
        String mime="image/png";
        boolean authorized=true, writeFailure, closeFailure, insertFailure, openFailure, publishFailure, deleteFailure;
        Runnable duringRead, duringWrite, beforePublish;
        ByteArrayOutputStream written=new ByteArrayOutputStream();
        Fixture(byte[] body){this.body=body;}
        public boolean current(){return authorized;}
        public AlbumSave.Reply open(String path,String cookie) {
            check(path.equals("/api/documents/"+ID+".png"),"Only exact frozen document path");
            check(cookie.equals(COOKIE),"Only exact authorized cookie"); opens++;
            return new AlbumSave.Reply(){
                public int status(){return status;}
                public String contentType(){return mime;}
                public long length(){return length;}
                public InputStream stream(){return new ByteArrayInputStream(body){
                    @Override public synchronized int read(byte[] b,int offset,int count){
                        if(duringRead!=null){Runnable action=duringRead;duringRead=null;action.run();}
                        return super.read(b,offset,count);
                    }
                };}
                public void close(){closes++;}
            };
        }
        public Object insert(String fileName) throws Exception {
            check(fileName.equals("bill-"+ID+".png"),"Filename has document ID, no customer data");
            if(insertFailure)throw new IOException();inserts++;return "synthetic-row";
        }
        public OutputStream open(Object row)throws Exception{
            if(openFailure)throw new IOException();
            return new OutputStream(){
                public void write(int b)throws IOException{written.write(b);}
                public void write(byte[] b,int offset,int count)throws IOException{
                    if(duringWrite!=null)duringWrite.run();
                    if(writeFailure)throw new IOException();written.write(b,offset,count);
                }
                public void close()throws IOException{if(closeFailure)throw new IOException();}
            };
        }
        public void publish(Object row)throws Exception{
            if(beforePublish!=null)beforePublish.run();
            if(publishFailure)throw new IOException();publishes++;
        }
        public void delete(Object row)throws Exception{deletes++;if(deleteFailure)throw new IOException();}
    }
    private static final class Connection extends HttpsURLConnection {
        boolean disconnected;
        int response=200;
        byte[] bytes;
        Connection(URL url,byte[] bytes){super(url);this.bytes=bytes;}
        public void disconnect(){disconnected=true;}
        public boolean usingProxy(){return false;}
        public void connect(){}
        public String getCipherSuite(){return "synthetic-only";}
        public Certificate[] getLocalCertificates(){return null;}
        public Certificate[] getServerCertificates(){return null;}
        public int getResponseCode(){return response;}
        public String getContentType(){return "image/png";}
        public long getContentLengthLong(){return bytes.length;}
        public InputStream getInputStream(){return new ByteArrayInputStream(bytes);}
    }
    private static void fail(AlbumSave save,long ticket,AlbumPolicy.Document doc,Fixture f,String code)throws Exception{
        try{save.save(ticket,doc,COOKIE,f);throw new AssertionError("Expected "+code);}
        catch(AlbumSave.Failure failure){check(code.equals(failure.code),"Failure code "+code+" actual "+failure.code);}
        check(f.publishes==0,"Failure never publishes");check(save.begin()>=0,"Slot releases after failure");
    }
    public static void main(String[] args)throws Exception{
        byte[] png=png();String url=target(sha(png));
        check(AlbumPolicy.UA_TOKEN.equals("YJZAlbum/1"),"Frozen UA token");
        check(document(png)!=null,"Valid command accepted");
        for(int i=0;i<5;i++)check(AlbumPolicy.accept(ORIGIN,TOP,url,i==0?"POST":"GET",i!=1,i!=2,i==3,i!=4)==null,"Frame/gesture/redirect/auth/method gate "+i);
        for(String bad:new String[]{url+"?x=1",url+"#x",url+"/",url.replace("https:","http:"),url.replace("billing.example","evil.example"),
                url.replace("billing.example","billing.example:8443"),url.replace("https://","https://u@"),url.replace(ID,ID.toUpperCase()),
                url.replace("/album/","/album/%31"),url.replace("/mobile-native/","/%6dobile-native/"),url.replace("/album/","/album/../album/"),
                url.replace(sha(png),sha(png).toUpperCase()),url.replace("billing.example/","billing.example:443/")}) {
            check(AlbumPolicy.accept(ORIGIN,TOP,bad,"GET",true,true,false,true)==null,"Reject tainted command");
        }
        for(String top:new String[]{"https://evil.example/mobile", "https://billing.example/api/documents/"+ID+".png", "https://billing.example/mobile?x=1"})
            check(AlbumPolicy.accept(ORIGIN,top,url,"GET",true,true,false,true)==null,"Reject untrusted top document");
        for(String reserved:new String[]{url,url+"?x=1",url.replace("/album/","/album%2f"),url.replace("mobile-native","%256dobile-native"),
                url.replace("/album/","/ALBUM/"),"https://other.example/mobile-native/album/bad","https://billing.example/mobile-native/album"})
            check(AlbumPolicy.isReserved(reserved),"Reserve malformed command from network");
        check(!AlbumPolicy.isReserved("https://billing.example/mobile"),"Normal navigation not reserved");
        check(COOKIE.equals(AlbumPolicy.sessionCookie("other=ignored; "+COOKIE)),"Extract only app session");
        for(String cookie:new String[]{null,"",COOKIE+";"+COOKIE,COOKIE+"\r\nx=y",COOKIE.replace("a","A"),"other=1"})
            check(AlbumPolicy.sessionCookie(cookie)==null,"Reject absent/injected/duplicate cookie");
        check(AlbumSave.validPng(png),"Synthetic valid PNG");
        byte[] corrupt=png.clone();corrupt[45]^=1;
        for(byte[] bad:new byte[][]{new byte[0],Arrays.copyOf(png,20),Arrays.copyOf(png,png.length-1),Arrays.copyOf(png,png.length+1),corrupt})
            check(!AlbumSave.validPng(bad),"PNG corruption/truncation rejected");

        Fixture good=new Fixture(png);good.length=png.length;AlbumSave saver=new AlbumSave(good,good);long ticket=saver.begin();
        check(saver.begin()==-1,"Concurrent click refused");saver.save(ticket,document(png),COOKIE,good);
        check(good.inserts==1&&good.publishes==1&&good.deletes==0,"Exactly one successful commit");
        check(Arrays.equals(png,good.written.toByteArray()),"Frozen bytes unchanged");check(good.closes==1,"Reply closed");
        check(saver.latest(ticket),"Current completion may display");saver.begin();check(!saver.latest(ticket),"Old completion cannot overwrite next result");
        for(int status:new int[]{301,302,303,307,308,404,500,201,401,403}){
            Fixture f=new Fixture(png);f.status=status;AlbumSave s=new AlbumSave(f,f);
            fail(s,s.begin(),document(png),f,status==401||status==403?"AUTH_REQUIRED":"HTTP_REJECTED");
            check(f.inserts==0&&f.opens==1&&f.closes==1,"No redirect/refetch or MediaStore write");
        }
        for(String type:new String[]{null,"text/html","image/jpeg","image/pngx"}){
            Fixture f=new Fixture(png);f.mime=type;AlbumSave s=new AlbumSave(f,f);fail(s,s.begin(),document(png),f,"INVALID_PNG");check(f.inserts==0,"Invalid MIME creates no row");
        }
        Fixture wrong=new Fixture(png);AlbumSave wrongSave=new AlbumSave(wrong,wrong);
        AlbumPolicy.Document mismatch=AlbumPolicy.accept(ORIGIN,TOP,target(repeat("0",64)),"GET",true,true,false,true);
        fail(wrongSave,wrongSave.begin(),mismatch,wrong,"DIGEST_MISMATCH");check(wrong.inserts==0,"Mismatch before insert");
        Fixture invalid=new Fixture(corrupt);AlbumSave invalidSave=new AlbumSave(invalid,invalid);
        fail(invalidSave,invalidSave.begin(),document(corrupt),invalid,"INVALID_PNG");
        for(boolean declared:new boolean[]{true,false}){
            Fixture f=new Fixture(declared?png:new byte[AlbumPolicy.MAX_BYTES+1]);f.length=declared?AlbumPolicy.MAX_BYTES+1:-1;
            AlbumSave s=new AlbumSave(f,f);fail(s,s.begin(),document(png),f,"TOO_LARGE");check(f.inserts==0,"Size cap before insert");
        }
        Fixture shortBody=new Fixture(png);shortBody.length=png.length+1;AlbumSave shortSave=new AlbumSave(shortBody,shortBody);
        fail(shortSave,shortSave.begin(),document(png),shortBody,"INVALID_PNG");
        for(int fault=0;fault<5;fault++){
            Fixture f=new Fixture(png);f.insertFailure=fault==0;f.openFailure=fault==1;f.writeFailure=fault==2;f.closeFailure=fault==3;f.publishFailure=fault==4;
            AlbumSave s=new AlbumSave(f,f);fail(s,s.begin(),document(png),f,"SAVE_FAILED");check(f.deletes==(fault==0?0:1),"Incomplete row removed for fault "+fault);
        }
        Fixture cleanup=new Fixture(png);cleanup.writeFailure=true;cleanup.deleteFailure=true;AlbumSave cleanupSave=new AlbumSave(cleanup,cleanup);
        fail(cleanupSave,cleanupSave.begin(),document(png),cleanup,"CLEANUP_FAILED");check(cleanup.deletes==1,"Cleanup failure still attempts delete");
        Fixture revoked=new Fixture(png);revoked.duringRead=()->revoked.authorized=false;AlbumSave revokedSave=new AlbumSave(revoked,revoked);
        fail(revokedSave,revokedSave.begin(),document(png),revoked,"CANCELLED");check(revoked.inserts==0,"Mid-read authorization loss writes nothing");
        Fixture changed=new Fixture(png);changed.duringWrite=()->changed.authorized=false;AlbumSave changedSave=new AlbumSave(changed,changed);
        fail(changedSave,changedSave.begin(),document(png),changed,"CANCELLED");check(changed.deletes==1,"Mid-write authorization loss cleans pending item");
        Fixture cancel=new Fixture(png);AlbumSave cancelled=new AlbumSave(cancel,cancel);long old=cancelled.begin();cancelled.cancel();
        fail(cancelled,old,document(png),cancel,"CANCELLED");check(cancel.opens==0,"Cancelled queued work makes no request");
        Fixture cancelRead=new Fixture(png);AlbumSave stopped=new AlbumSave(cancelRead,cancelRead);cancelRead.duringRead=()->stopped.cancel();
        fail(stopped,stopped.begin(),document(png),cancelRead,"CANCELLED");check(cancelRead.inserts==0,"Lifecycle cancellation blocks insert");
        Fixture cancelWrite=new Fixture(png);AlbumSave stoppedWrite=new AlbumSave(cancelWrite,cancelWrite);cancelWrite.duringWrite=()->stoppedWrite.cancel();
        fail(stoppedWrite,stoppedWrite.begin(),document(png),cancelWrite,"CANCELLED");check(cancelWrite.deletes==1,"Lifecycle cancellation removes pending item");
        for(boolean lifecycle:new boolean[]{true,false}) {
            Fixture publishRace=new Fixture(png);AlbumSave racedSave=new AlbumSave(publishRace,publishRace);
            publishRace.beforePublish=()->{if(lifecycle)racedSave.cancel();else publishRace.authorized=false;};
            try{racedSave.save(racedSave.begin(),document(png),COOKIE,publishRace);throw new AssertionError("Published after invalidation");}
            catch(AlbumSave.Failure failure){check(failure.code.equals("CANCELLED"),"No success if authorization changes during publish");}
            check(publishRace.publishes==1&&publishRace.deletes==1,"Provider publish raced by cancellation is rolled back");
        }

        Connection connection=new Connection(new URL("https://billing.example/api/documents/"+ID+".png"),png);
        final int[] connectionCount={0};
        AlbumHttpSource http=new AlbumHttpSource(ORIGIN,target->{
            connectionCount[0]++;check(target.toString().equals(connection.getURL().toString()),"HTTPS target cannot escape fixed origin");return connection;
        });
        try(AlbumSave.Reply reply=http.open("/api/documents/"+ID+".png",COOKIE)){
            check(!connection.getInstanceFollowRedirects(),"Native HTTPS never follows redirect");
            check(connection.getRequestMethod().equals("GET"),"Native HTTPS only GET");
            check(connection.getRequestProperty("Cookie").equals(COOKIE),"Native HTTPS gets filtered app cookie");
            check(connection.getRequestProperty("Authorization")==null,"No bearer/browser credentials forwarded");
            check(connection.getRequestProperty("Accept").equals("image/png"),"PNG negotiation");
            check(connection.getConnectTimeout()==15000&&connection.getReadTimeout()==20000,"Finite transport timeouts");
            check(!connection.getUseCaches(),"No cached authorization response");
            check(reply.status()==200&&reply.length()==png.length,"Transport reports response metadata");
            try(InputStream input=reply.stream()){check(input.read()==137,"Native stream returns PNG bytes");}
        }
        check(connection.disconnected,"Native connection closes");
        for(String path:new String[]{"https://evil.example/api/documents/"+ID+".png","/api/documents/"+ID+".png?x=1","/api/documents/../x.png"}){
            try{http.open(path,COOKIE);throw new AssertionError("Unsafe transport path");}catch(IllegalArgumentException expected){check(true,"Native source rejects arbitrary paths");}
        }
        try{http.open("/api/documents/"+ID+".png",COOKIE+";other=forbidden");throw new AssertionError("Unsafe transport cookie");}
        catch(IllegalArgumentException expected){check(true,"Source cannot forward extra cookies");}
        check(connectionCount[0]==1,"Invalid source requests create no connections");
        Connection redirectConnection=new Connection(connection.getURL(),png);redirectConnection.response=302;
        AlbumHttpSource redirectSource=new AlbumHttpSource(ORIGIN,target->redirectConnection);Fixture redirectStore=new Fixture(png);
        AlbumSave redirectSaver=new AlbumSave(redirectSource,redirectStore);
        fail(redirectSaver,redirectSaver.begin(),document(png),redirectStore,"HTTP_REJECTED");
        check(redirectConnection.disconnected&&!redirectConnection.getInstanceFollowRedirects(),"Redirect transport stays closed without follow");
        Connection cancelledConnection=new Connection(connection.getURL(),png);
        AlbumHttpSource cancelSource=new AlbumHttpSource(ORIGIN,target->cancelledConnection);
        AlbumSave.Reply pendingReply=cancelSource.open("/api/documents/"+ID+".png",COOKIE);cancelSource.cancel();
        check(cancelledConnection.disconnected,"Lifecycle cancel disconnects active HTTPS");pendingReply.close();
        System.out.println("W34 album offline checks passed: "+checked);
    }
}
