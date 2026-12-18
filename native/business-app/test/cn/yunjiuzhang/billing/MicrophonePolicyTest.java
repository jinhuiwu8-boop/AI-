package cn.yunjiuzhang.billing;

/** Pure Java synthetic permission/lifecycle matrix; no Android, microphone, server or account. */
public final class MicrophonePolicyTest {
    private static int checked;
    private static final OriginPolicy ORIGIN = OriginPolicy.fromBuildOrigin("https://billing.example");
    private static final String[] AUDIO = { MicrophonePolicy.AUDIO_CAPTURE };
    private static void check(boolean value, String label) { checked++; if (!value) throw new AssertionError(label); }
    private static MicrophonePolicy.State state(boolean enabled, boolean authorized, boolean foreground, boolean loaded,
            String top, long auth, long page) {
        return new MicrophonePolicy.State(enabled, authorized, foreground, loaded, top, auth, page);
    }
    private static MicrophonePolicy.State ready() { return state(true,true,true,true,"https://billing.example/mobile#create",7,11); }
    private static final class Request implements MicrophonePolicy.Request {
        final Object identity = new Object();
        String origin = "https://billing.example";
        String[] resources = AUDIO.clone();
        int grants, denials;
        boolean throwGrant, throwDeny, throwOrigin;
        Runnable granting;
        public Object identity() { return identity; }
        public String origin() { if (throwOrigin) throw new IllegalStateException(); return origin; }
        public String[] resources() { return resources; }
        public void grantAudio() {
            if (throwGrant) throw new IllegalStateException();
            grants++; if (granting != null) granting.run();
        }
        public void deny() { denials++; if (throwDeny) throw new IllegalStateException(); }
    }
    private static final class Fixture implements MicrophonePolicy.Environment, MicrophonePolicy.Platform {
        MicrophonePolicy.State current = ready();
        boolean osGranted, throwRequest, throwCheck;
        int dialogs;
        Runnable requesting, checking;
        final MicrophonePolicy policy = new MicrophonePolicy(ORIGIN,this,this);
        public MicrophonePolicy.State current() { return current; }
        public boolean hasAudioPermission() {
            if (checking != null) { Runnable action = checking; checking = null; action.run(); }
            if (throwCheck) throw new IllegalStateException(); return osGranted;
        }
        public void requestAudioPermission() {
            dialogs++; if (requesting != null) requesting.run(); if (throwRequest) throw new IllegalStateException();
        }
    }
    private static void denied(Fixture fixture, Request request, String label) {
        fixture.policy.request(request);
        check(request.grants == 0 && request.denials == 1 && fixture.dialogs == 0,label);
    }
    public static void main(String[] args) {
        check("YJZMic/1".equals(MicrophonePolicy.UA_TOKEN),"Independent microphone product token");
        check(MicrophonePolicy.eligible(ORIGIN,ready(),"https://billing.example",AUDIO),"Canonical audio permission eligible");
        check(MicrophonePolicy.eligible(ORIGIN,ready(),"https://billing.example/",AUDIO),"WebView serialized origin slash eligible");
        for (int flag=0;flag<4;flag++) {
            Fixture f = new Fixture(); f.current = state(flag!=0,flag!=1,flag!=2,flag!=3,ready().topUrl,7,11);
            denied(f,new Request(),"Feature/auth/foreground/loaded required "+flag);
        }
        for (String top : new String[]{null,"", "https://evil.example/mobile#create", "http://billing.example/mobile#create",
                "https://billing.example:8443/mobile#create", "https://billing.example/mobile#home", "https://billing.example/mobile",
                "https://billing.example/mobile?x=1#create", "https://billing.example/mobile/#create", "https://billing.example/mobile#cre%61te",
                "https://u@billing.example/mobile#create", "https://billing.example/mobile#Create", "https://billing.example/mobile#create/", "https://billing.example/mobile#create?x=1"}) {
            Fixture f=new Fixture(); f.current=state(true,true,true,true,top,7,11);denied(f,new Request(),"Exact top-level create page required");
        }
        for (String origin : new String[]{null,"", "https://evil.example", "https://billing.example.evil", "https://billing.example:8443",
                "https://billing.example/mobile", "https://billing.example?x=1", "https://u@billing.example", "http://billing.example", "null",
                "https://billing.example/#x", "https://billing.example/%2f", "https://billing.example/../"}) {
            Fixture f=new Fixture(); Request r=new Request();r.origin=origin;denied(f,r,"Only configured HTTPS permission origin");
        }
        for (String[] resources : new String[][]{null,new String[0],{"android.webkit.resource.VIDEO_CAPTURE"},
                {MicrophonePolicy.AUDIO_CAPTURE,"android.webkit.resource.VIDEO_CAPTURE"},{MicrophonePolicy.AUDIO_CAPTURE,MicrophonePolicy.AUDIO_CAPTURE},
                {"android.webkit.resource.PROTECTED_MEDIA_ID"},{null},{MicrophonePolicy.AUDIO_CAPTURE.toLowerCase(java.util.Locale.ROOT)}}) {
            Fixture f=new Fixture();Request r=new Request();r.resources=resources;denied(f,r,"Camera/mixed/unknown resources rejected");
        }
        check(!MicrophonePolicy.eligible(null,ready(),"https://billing.example",AUDIO),"Origin must exist");
        check(!MicrophonePolicy.eligible(OriginPolicy.fromBuildOrigin(""),ready(),"https://billing.example",AUDIO),"Origin configured");
        check(!MicrophonePolicy.eligible(ORIGIN,null,"https://billing.example",AUDIO),"Live state required");
        check(MicrophonePolicy.cleanupPage(ORIGIN,true,ready().topUrl),"Fixed cleanup allowed on native-owned create document even after authorization loss");
        check(MicrophonePolicy.cleanupPage(ORIGIN,true,"https://billing.example/mobile#home"),"Leaving create can clean reused origin permission on same business document");
        check(!MicrophonePolicy.cleanupPage(ORIGIN,false,ready().topUrl),"Legacy build never receives native capture cleanup");
        for(String top:new String[]{null,"https://evil.example/mobile#create","https://billing.example/other#create","https://billing.example/mobile?x=1#create"})
            check(!MicrophonePolicy.cleanupPage(ORIGIN,true,top),"Cleanup cannot target other origin/path or tainted document");
        check(MicrophonePolicy.audioGrantedResult(new String[]{MicrophonePolicy.RECORD_AUDIO},new int[]{0}),"Exact system grant callback");
        check(!MicrophonePolicy.audioGrantedResult(null,new int[]{0}),"Missing callback permission denied");
        check(!MicrophonePolicy.audioGrantedResult(new String[]{MicrophonePolicy.RECORD_AUDIO},null),"Missing callback grants denied");
        check(!MicrophonePolicy.audioGrantedResult(new String[0],new int[0]),"Dismissed dialog denied");
        check(!MicrophonePolicy.audioGrantedResult(new String[]{"android.permission.CAMERA"},new int[]{0}),"Camera callback cannot grant audio");
        check(!MicrophonePolicy.audioGrantedResult(new String[]{MicrophonePolicy.RECORD_AUDIO},new int[]{-1}),"System denial respected");
        check(!MicrophonePolicy.audioGrantedResult(new String[]{MicrophonePolicy.RECORD_AUDIO,"android.permission.CAMERA"},new int[]{0,0}),"Mixed callback denied");
        check(!MicrophonePolicy.audioGrantedResult(new String[]{MicrophonePolicy.RECORD_AUDIO},new int[]{0,0}),"Malformed grant array denied");

        Fixture happy=new Fixture();Request first=new Request();happy.policy.request(first);
        check(happy.dialogs==1&&happy.policy.awaitingSystemResult(),"Exactly one Android request starts");
        check(first.grants==0&&first.denials==0,"No WebView grant before Android decision");
        happy.policy.request(first);check(first.denials==0&&happy.dialogs==1,"Duplicate delivery does not cancel original");
        Request parallel=new Request();happy.policy.request(parallel);
        check(parallel.denials==1&&parallel.grants==0&&happy.dialogs==1,"Parallel request cannot steal Android result");
        // A permission dialog causes onPause, with no onStop: foreground snapshot remains unchanged.
        happy.osGranted=true;happy.policy.systemResult(true);
        check(first.grants==1&&first.denials==0&&!happy.policy.awaitingSystemResult(),"Legitimate modal-pause result grants original audio");
        happy.policy.systemResult(true);check(first.grants==1,"Unsolicited/duplicate callback without pending request ignored");
        check(happy.policy.invalidate(),"Granted stream requests fixed cleanup on leave");
        check(!happy.policy.invalidate(),"Cleanup idempotent");
        Request second=new Request();happy.policy.request(second);
        check(second.grants==1&&happy.dialogs==1,"Previously granted Android permission still checks page, no new dialog");

        for(boolean os:new boolean[]{true,false}) {
            Fixture f=new Fixture();Request r=new Request();f.policy.request(r);f.osGranted=os;f.policy.systemResult(!os);
            check(r.grants==0&&r.denials==1,"Both system decision and current OS grant required");
            check(!f.policy.awaitingSystemResult(),"Decision releases system barrier");
        }
        Fixture cancelled=new Fixture();Request old=new Request();cancelled.policy.request(old);
        cancelled.policy.cancelled(new Object());check(old.denials==0&&cancelled.policy.awaitingSystemResult(),"Unrelated cancellation cannot release pending request");
        cancelled.policy.cancelled(old.identity);check(cancelled.policy.awaitingSystemResult(),"Cancelled request retains old Android result barrier");
        Request duringCancel=new Request();cancelled.osGranted=true;cancelled.policy.request(duringCancel);
        check(duringCancel.denials==1&&duringCancel.grants==0&&cancelled.dialogs==1,"Even current OS grant cannot bypass outstanding result");
        cancelled.policy.systemResult(true);check(old.grants==0&&old.denials==0,"Cancelled WebView request not completed twice");
        cancelled.policy.request(old);check(old.grants==0&&old.denials==1,"Cancelled request object cannot be revived after result");
        Request afterCancel=new Request();cancelled.policy.request(afterCancel);check(afterCancel.grants==1,"Fresh request allowed only after original callback");
        Fixture earlyCancel=new Fixture();Request cancelledBeforeQueue=new Request();earlyCancel.policy.cancelled(cancelledBeforeQueue.identity);
        earlyCancel.policy.request(cancelledBeforeQueue);check(cancelledBeforeQueue.denials==1&&earlyCancel.dialogs==0,"Cancellation before request queue delivery cannot trigger Android prompt");

        Fixture leave=new Fixture();Request pending=new Request();leave.policy.request(pending);
        check(leave.policy.invalidate()&&pending.denials==1,"Leaving page denies original pending WebView request");
        Request newer=new Request();leave.policy.request(newer);check(newer.denials==1&&leave.dialogs==1,"New page request waits for old dialog result");
        leave.osGranted=true;leave.policy.systemResult(true);check(pending.grants==0&&newer.grants==0,"Old result grants neither old nor denied new request");
        Request fresh=new Request();leave.policy.request(fresh);check(fresh.grants==1,"Fresh post-callback operation works");

        for(int change=0;change<8;change++) {
            Fixture f=new Fixture();Request r=new Request();f.policy.request(r);
            f.current=state(change!=0,change!=1,change!=2,change!=3,change==4?"https://billing.example/mobile#home":ready().topUrl,
                    change==5?8:7,change==6?12:11);
            if(change==7)r.resources=new String[]{MicrophonePolicy.AUDIO_CAPTURE,"android.webkit.resource.VIDEO_CAPTURE"};
            f.osGranted=true;f.policy.systemResult(true);
            check(r.grants==0&&r.denials==1,"Result rechecks current page/auth/lifecycle/resources "+change);
        }
        Fixture originChanged=new Fixture();Request originRequest=new Request();originChanged.policy.request(originRequest);
        originRequest.origin="https://evil.example";originChanged.osGranted=true;originChanged.policy.systemResult(true);
        check(originRequest.grants==0&&originRequest.denials==1,"Result rechecks permission request origin");
        Fixture checkedChanged=new Fixture();checkedChanged.osGranted=true;
        checkedChanged.checking=()->checkedChanged.current=state(true,true,true,true,ready().topUrl,8,11);
        Request checkRace=new Request();checkedChanged.policy.request(checkRace);
        check(checkRace.grants==0&&checkRace.denials==1,"Immediate OS-granted branch also binds authorization generation");
        Fixture resultCheckRace=new Fixture();Request resultRace=new Request();resultCheckRace.policy.request(resultRace);
        resultCheckRace.osGranted=true;resultCheckRace.checking=()->resultCheckRace.current=state(true,true,true,true,ready().topUrl,8,11);
        resultCheckRace.policy.systemResult(true);check(resultRace.grants==0&&resultRace.denials==1,"State is re-read after final OS permission check");

        Fixture restored=new Fixture();restored.policy.restoreAwaitingSystemResult(true);restored.policy.restoreAwaitingSystemResult(false);
        Request restoredRequest=new Request();restored.policy.request(restoredRequest);
        check(restoredRequest.denials==1&&restored.dialogs==0,"Restored Activity retains outstanding result barrier");
        restored.osGranted=true;restored.policy.systemResult(true);
        check(restoredRequest.grants==0,"Recreated Activity cannot grant request using old Activity callback");
        Request postRestore=new Request();restored.policy.request(postRestore);check(postRestore.grants==1,"New request after consumed restored callback");

        Fixture destroy=new Fixture();Request dying=new Request();destroy.policy.request(dying);
        check(destroy.policy.close()&&dying.denials==1,"Destruction releases pending WebView request");
        destroy.osGranted=true;destroy.policy.systemResult(true);Request afterDestroy=new Request();destroy.policy.request(afterDestroy);
        check(dying.grants==0&&afterDestroy.grants==0&&afterDestroy.denials==1,"No grant after destruction");
        Fixture modalCancel=new Fixture();Request reentrant=new Request();modalCancel.requesting=()->modalCancel.policy.invalidate();
        modalCancel.policy.request(reentrant);check(reentrant.denials==1&&modalCancel.policy.awaitingSystemResult(),"Reentrant dialog cancellation preserves barrier");
        modalCancel.osGranted=true;modalCancel.policy.systemResult(true);check(reentrant.grants==0,"Reentrant cancelled request never revived");
        Fixture unavailable=new Fixture();unavailable.throwRequest=true;Request failedDialog=new Request();unavailable.policy.request(failedDialog);
        check(failedDialog.denials==1&&unavailable.policy.awaitingSystemResult(),"Uncertain dialog launch stays closed awaiting original result");
        Request afterFailure=new Request();unavailable.policy.request(afterFailure);check(afterFailure.denials==1&&unavailable.dialogs==1,"No second dialog after uncertain launch");
        unavailable.policy.systemResult(false);check(!unavailable.policy.awaitingSystemResult(),"Failure callback clears uncertain launch barrier");
        Fixture badCheck=new Fixture();badCheck.throwCheck=true;denied(badCheck,new Request(),"OS permission check failure denied");
        Fixture badOrigin=new Fixture();Request gettersFail=new Request();gettersFail.throwOrigin=true;denied(badOrigin,gettersFail,"Request metadata failure denied");
        Fixture badGrant=new Fixture();badGrant.osGranted=true;Request grantFails=new Request();grantFails.throwGrant=true;
        badGrant.policy.request(grantFails);check(grantFails.grants==0&&grantFails.denials==1,"WebView grant exception safely denied");
        Fixture badDeny=new Fixture();badDeny.current=state(false,true,true,true,ready().topUrl,7,11);Request denyFails=new Request();denyFails.throwDeny=true;
        denied(badDeny,denyFails,"Already-cancelled WebView denial cannot crash caller");
        Fixture reentrantGrant=new Fixture();reentrantGrant.osGranted=true;Request instant=new Request();final boolean[] stopped={false};
        instant.granting=()->stopped[0]=reentrantGrant.policy.invalidate();reentrantGrant.policy.request(instant);
        check(instant.grants==1&&stopped[0]&&!reentrantGrant.policy.invalidate(),"Reentrant grant cleanup does not revive active state");

        Fixture cached=new Fixture();
        check(!cached.policy.started(),"No synthetic pageshow before a native pagehide");
        cached.current=state(true,true,false,true,ready().topUrl,7,11);
        check(cached.policy.stopped(),"Background cleans controlled create page even without any PermissionRequest");
        check(cached.dialogs==0,"Reused WebView cleanup never asks Android for permission");
        cached.current=ready();check(cached.policy.started(),"Returning foreground refreshes reused WebView after fixed pagehide");
        check(!cached.policy.started(),"Paired pageshow emitted once");
        cached.policy.stopped();cached.current=state(true,false,true,true,ready().topUrl,8,11);
        check(!cached.policy.started(),"Returning with invalid authorization cannot refresh old capture page");
        check(!cached.policy.started(),"Discarded lifecycle signal cannot bleed into later authorization");
        Fixture background=new Fixture();Request bgRequest=new Request();background.policy.request(bgRequest);
        background.current=state(true,true,false,true,ready().topUrl,7,11);
        check(background.policy.stopped()&&bgRequest.denials==1,"onStop releases pending WebView request");
        background.current=ready();check(background.policy.started(),"Returning redraws controls even with old system dialog unresolved");
        Request afterBackground=new Request();background.policy.request(afterBackground);
        check(afterBackground.denials==1&&background.dialogs==1,"onStart cannot bypass old Android result barrier");
        background.osGranted=true;background.policy.systemResult(true);check(bgRequest.grants==0&&afterBackground.grants==0,"Late background result grants nothing");
        for(int mode=0;mode<5;mode++) {
            Fixture f=new Fixture();f.current=state(mode!=0,mode!=1,false,mode!=2,mode==3?"https://billing.example/mobile#home":mode==4?"https://evil.example/mobile#create":ready().topUrl,7,11);
            check(!f.policy.stopped(),"No synthetic media event to disabled/untrusted/non-create/unloaded page "+mode);
            f.current=ready();check(!f.policy.started(),"No unmatched pageshow "+mode);
        }
        Fixture destroyedHidden=new Fixture();destroyedHidden.policy.stopped();destroyedHidden.policy.close();
        check(!destroyedHidden.policy.started(),"Destroyed Activity cannot dispatch resumed capture signal");
        System.out.println("W35 microphone policy checks passed: "+checked);
    }
}
