package cn.yunjiuzhang.billing;

import java.util.ArrayList;
import java.util.List;

/** Synthetic native context/system callbacks only. No Android credentials, keystore or network. */
public final class DeviceCredentialPolicyTest {
    private static int checked;
    private static final String OWNER = "synthetic-owner";
    private static final String KEY = repeat('a',64);
    private static final String ORIGIN = "https://billing.example";
    private static String repeat(char value,int count){StringBuilder text=new StringBuilder();for(int i=0;i<count;i++)text.append(value);return text.toString();}
    private static void check(boolean condition,String label){checked++;if(!condition)throw new AssertionError(label);}
    private static DeviceCredentialPolicy.State state(boolean enabled,boolean authorized,boolean foreground,String owner,String key,long auth,long nativeEpoch,long ui){
        return new DeviceCredentialPolicy.State(enabled,authorized,foreground,owner,key,auth,nativeEpoch,ui);
    }
    private static DeviceCredentialPolicy.State ready(){return state(true,true,true,OWNER,KEY,4,7,11);}
    private static final class Sink implements DeviceCredentialPolicy.Listener {
        int observations;
        final List<DeviceCredentialPolicy.Failure> errors=new ArrayList<>();
        Runnable ready;
        boolean throwError;
        public void observationReady(){observations++;if(ready!=null)ready.run();}
        public void failed(DeviceCredentialPolicy.Failure error){errors.add(error);if(throwError)throw new IllegalStateException();}
    }
    private static final class Platform implements DeviceCredentialPolicy.Prompt {
        final List<DeviceCredentialPolicy.Callback> callbacks=new ArrayList<>();
        final List<Integer> cancellations=new ArrayList<>();
        DeviceCredentialPolicy.Failure unavailable;
        boolean throwAvailability,throwLaunch,throwCancel,returnNull,synchronousSuccess,throwAfterSuccess;
        Runnable checking,starting;
        public DeviceCredentialPolicy.Failure unavailable(){if(checking!=null)checking.run();if(throwAvailability)throw new IllegalStateException();return unavailable;}
        public DeviceCredentialPolicy.Cancellation start(DeviceCredentialPolicy.Challenge challenge,DeviceCredentialPolicy.Callback callback){
            if(throwLaunch)throw new IllegalStateException();
            final int index=callbacks.size();callbacks.add(callback);cancellations.add(0);
            if(starting!=null)starting.run();
            if(synchronousSuccess)callback.completed(DeviceCredentialPolicy.Outcome.DEVICE_CREDENTIAL);
            if(throwAfterSuccess)throw new IllegalStateException();
            if(returnNull)return null;
            return ()->{cancellations.set(index,cancellations.get(index)+1);callback.failed(DeviceCredentialPolicy.Failure.CANCELLED);if(throwCancel)throw new IllegalStateException();};
        }
        void success(int index){callbacks.get(index).completed(DeviceCredentialPolicy.Outcome.DEVICE_CREDENTIAL);}
    }
    private static final class Fixture implements DeviceCredentialPolicy.Environment,DeviceCredentialPolicy.Clock {
        DeviceCredentialPolicy.State state=ready();
        long time=1000000L;
        int sequence;
        boolean throwState,throwClock;
        final Platform platform=new Platform();
        final DeviceCredentialPolicy policy=new DeviceCredentialPolicy(OriginPolicy.fromBuildOrigin(ORIGIN),this,this,platform);
        Fixture(){policy.onStart();}
        public DeviceCredentialPolicy.State current(){if(throwState)throw new IllegalStateException();return state;}
        public long nowMillis(){if(throwClock)throw new IllegalStateException();return time;}
        DeviceCredentialPolicy.Challenge challenge(){return new DeviceCredentialPolicy.Challenge(String.format("%032x",++sequence),repeat('b',64),
                DeviceCredentialPolicy.PURPOSE,ORIGIN,OWNER,KEY,4,time+10000);}
    }
    private static void rejected(Fixture f,DeviceCredentialPolicy.Challenge c,DeviceCredentialPolicy.Failure expected,String label){
        Sink sink=new Sink();check(!f.policy.begin(c,sink),label+" rejected");
        check(sink.observations==0&&sink.errors.size()==1&&sink.errors.get(0)==expected,label+" exact failure");
        check(f.platform.callbacks.isEmpty()&&f.policy.takeObservation()==null,label+" no system prompt or usable result");
    }
    private static DeviceCredentialPolicy.Challenge changed(DeviceCredentialPolicy.Challenge c,String id,String nonce,String purpose,String origin,String owner,String key,long auth,long expiry){
        return new DeviceCredentialPolicy.Challenge(id,nonce,purpose,origin,owner,key,auth,expiry);
    }
    public static void main(String[] arguments){
        Fixture f=new Fixture();DeviceCredentialPolicy.Challenge c=f.challenge();Sink sink=new Sink();
        check(f.policy.begin(c,sink),"Valid native attempt starts");check(sink.observations==0,"Starting prompt is not authentication");
        f.platform.success(0);check(sink.observations==1&&sink.errors.isEmpty(),"Device credential callback creates one local observation");
        DeviceCredentialPolicy.Observation observation=f.policy.takeObservation();
        check(observation!=null&&observation.challenge==c,"Observation retains immutable exact server challenge");
        check(observation.observedAtMillis==f.time&&observation.source.equals("ANDROID_DEVICE_CREDENTIAL_CALLBACK"),"Native result context and time");
        check(!observation.serverVerified&&!observation.passwordChangeAuthorized,"Native success never authorizes server password change");
        check(f.policy.takeObservation()==null,"Observation consumed once");
        f.platform.success(0);check(sink.observations==1,"Duplicate callback ignored");
        Sink replay=new Sink();check(!f.policy.begin(c,replay)&&replay.errors.get(0)==DeviceCredentialPolicy.Failure.REPLAY,"Consumed challenge cannot reopen prompt");
        check(f.platform.cancellations.get(0)==1,"Successful prompt resources released");
        Fixture replaced=new Fixture();replaced.policy.begin(replaced.challenge(),new Sink());replaced.platform.success(0);
        Sink malformedReplacement=new Sink();check(!replaced.policy.begin(null,malformedReplacement),"Invalid replacement request rejected");
        check(replaced.policy.takeObservation()==null,"Rejected replacement cannot consume old challenge observation");

        for(int field=0;field<3;field++){
            Fixture denied=new Fixture();denied.state=state(field!=0,field!=1,field!=2,OWNER,KEY,4,7,11);
            rejected(denied,denied.challenge(),field==0?DeviceCredentialPolicy.Failure.DISABLED:field==1?DeviceCredentialPolicy.Failure.AUTHORIZATION_CHANGED:DeviceCredentialPolicy.Failure.BACKGROUND,"State prerequisite "+field);
        }
        Fixture stopped=new Fixture();stopped.policy.onStop();rejected(stopped,stopped.challenge(),DeviceCredentialPolicy.Failure.BACKGROUND,"Lifecycle must be started");
        Fixture unconfigured=new Fixture();DeviceCredentialPolicy closed=new DeviceCredentialPolicy(OriginPolicy.fromBuildOrigin(""),unconfigured,unconfigured,unconfigured.platform);
        closed.onStart();Sink disabled=new Sink();check(!closed.begin(unconfigured.challenge(),disabled)&&disabled.errors.get(0)==DeviceCredentialPolicy.Failure.DISABLED,"Empty origin closed");

        for(int field=0;field<11;field++){
            Fixture bad=new Fixture();DeviceCredentialPolicy.Challenge good=bad.challenge();
            DeviceCredentialPolicy.Challenge malformed=changed(good,field==0?"BAD":good.id,field==1?"short":good.nonce,
                    field==2?"LOGIN":good.purpose,field==3?"https://evil.example":good.serviceOrigin,
                    field==4?"another-owner":good.ownerSubject,field==5?repeat('c',64):good.deviceKeySha256,
                    field==6?5:good.authorizationGeneration,field==7?bad.time:field==8?bad.time+300001:field==9?-1:good.expiresAtMillis);
            if(field==10)malformed=null;
            DeviceCredentialPolicy.Failure expected=field==4||field==5||field==6?DeviceCredentialPolicy.Failure.AUTHORIZATION_CHANGED:
                    field==7||field==9?DeviceCredentialPolicy.Failure.EXPIRED:DeviceCredentialPolicy.Failure.INVALID_CHALLENGE;
            rejected(bad,malformed,expected,"Challenge field "+field);
        }
        for(DeviceCredentialPolicy.Failure capability:new DeviceCredentialPolicy.Failure[]{DeviceCredentialPolicy.Failure.UNSUPPORTED,
                DeviceCredentialPolicy.Failure.PERMISSION_MISSING,DeviceCredentialPolicy.Failure.NO_CREDENTIAL,DeviceCredentialPolicy.Failure.SYSTEM_UNAVAILABLE}){
            Fixture unavailable=new Fixture();unavailable.platform.unavailable=capability;rejected(unavailable,unavailable.challenge(),capability,"System capability "+capability);
        }
        Fixture nullState=new Fixture();nullState.state=null;rejected(nullState,nullState.challenge(),DeviceCredentialPolicy.Failure.DISABLED,"Missing trusted context");
        Fixture stateFailure=new Fixture();stateFailure.throwState=true;rejected(stateFailure,stateFailure.challenge(),DeviceCredentialPolicy.Failure.SYSTEM_UNAVAILABLE,"Trusted context unavailable");
        Fixture timeFailure=new Fixture();timeFailure.throwClock=true;rejected(timeFailure,timeFailure.challenge(),DeviceCredentialPolicy.Failure.SYSTEM_UNAVAILABLE,"Clock unavailable");
        Fixture availableRace=new Fixture();availableRace.platform.checking=()->availableRace.state=state(true,false,true,OWNER,KEY,4,7,11);
        rejected(availableRace,availableRace.challenge(),DeviceCredentialPolicy.Failure.AUTHORIZATION_CHANGED,"Context rechecked after system availability");

        Fixture busy=new Fixture();Sink original=new Sink();DeviceCredentialPolicy.Challenge first=busy.challenge();busy.policy.begin(first,original);
        Sink parallel=new Sink();check(!busy.policy.begin(busy.challenge(),parallel)&&parallel.errors.get(0)==DeviceCredentialPolicy.Failure.BUSY,"Concurrent request cannot steal current prompt");
        busy.platform.success(0);check(original.observations==1&&parallel.observations==0,"Original system callback stays bound");

        for(int mode=0;mode<8;mode++){
            Fixture stale=new Fixture();Sink result=new Sink();stale.policy.begin(stale.challenge(),result);
            stale.state=state(mode!=0,mode!=1,mode!=2,mode==3?"other":OWNER,mode==4?repeat('c',64):KEY,mode==5?5:4,mode==6?8:7,mode==7?12:11);
            stale.platform.success(0);
            check(result.observations==0&&result.errors.size()==1&&stale.policy.takeObservation()==null,"Callback rejects changed context "+mode);
            check(stale.platform.cancellations.get(0)==1,"Changed context releases system prompt "+mode);
        }
        for(int terminal=0;terminal<5;terminal++){
            Fixture cancelled=new Fixture();Sink result=new Sink();DeviceCredentialPolicy.Challenge pending=cancelled.challenge();cancelled.policy.begin(pending,result);
            if(terminal==0)cancelled.policy.cancel();if(terminal==1)cancelled.policy.onStop();if(terminal==2)cancelled.policy.authorizationChanged();
            if(terminal==3)cancelled.policy.pageInvalidated();if(terminal==4)cancelled.policy.close();
            cancelled.platform.success(0);
            check(result.observations==0&&result.errors.size()==1&&cancelled.policy.takeObservation()==null,"Cancellation/background/rotation/auth/destroy releases result "+terminal);
            check(cancelled.platform.cancellations.get(0)==1,"Cancel invoked once "+terminal);
        }
        Fixture cancelledReplay=new Fixture();DeviceCredentialPolicy.Challenge cancelledChallenge=cancelledReplay.challenge();cancelledReplay.policy.begin(cancelledChallenge,new Sink());cancelledReplay.policy.cancel();
        Sink afterCancel=new Sink();check(!cancelledReplay.policy.begin(cancelledChallenge,afterCancel)&&afterCancel.errors.get(0)==DeviceCredentialPolicy.Failure.REPLAY,"Cancelled challenge needs a fresh server request");

        Fixture expiry=new Fixture();Sink expired=new Sink();DeviceCredentialPolicy.Challenge deadline=expiry.challenge();expiry.policy.begin(deadline,expired);
        expiry.time=deadline.expiresAtMillis;expiry.policy.checkExpiry();expiry.platform.success(0);
        check(expired.observations==0&&expired.errors.get(0)==DeviceCredentialPolicy.Failure.EXPIRED&&expiry.platform.cancellations.get(0)==1,"Timer expiry cancels before late success");
        Fixture callbackExpiry=new Fixture();Sink tooLate=new Sink();DeviceCredentialPolicy.Challenge expiredAtResult=callbackExpiry.challenge();callbackExpiry.policy.begin(expiredAtResult,tooLate);
        callbackExpiry.time=expiredAtResult.expiresAtMillis;callbackExpiry.platform.success(0);
        check(tooLate.observations==0&&tooLate.errors.get(0)==DeviceCredentialPolicy.Failure.EXPIRED,"No observation if callback arrived at expiry");
        Fixture buffered=new Fixture();buffered.policy.begin(buffered.challenge(),new Sink());buffered.platform.success(0);buffered.state=state(true,true,true,OWNER,KEY,4,8,11);
        check(buffered.policy.takeObservation()==null,"Native consumption rechecks authorization generation");
        Fixture bufferedTime=new Fixture();DeviceCredentialPolicy.Challenge bufferedChallenge=bufferedTime.challenge();bufferedTime.policy.begin(bufferedChallenge,new Sink());bufferedTime.platform.success(0);bufferedTime.time=bufferedChallenge.expiresAtMillis;
        check(bufferedTime.policy.takeObservation()==null,"Buffered evidence expires before native consumption");
        for(int transition=0;transition<4;transition++){
            Fixture bufferedStop=new Fixture();bufferedStop.policy.begin(bufferedStop.challenge(),new Sink());bufferedStop.platform.success(0);
            if(transition==0)bufferedStop.policy.onStop();if(transition==1)bufferedStop.policy.authorizationChanged();
            if(transition==2)bufferedStop.policy.pageInvalidated();if(transition==3)bufferedStop.policy.close();
            check(bufferedStop.policy.takeObservation()==null,"Buffered observation cleared on lifecycle/context transition "+transition);
        }

        Fixture wrongType=new Fixture();Sink notCredential=new Sink();wrongType.policy.begin(wrongType.challenge(),notCredential);
        wrongType.platform.callbacks.get(0).completed(DeviceCredentialPolicy.Outcome.OTHER_AUTHENTICATOR);
        check(notCredential.errors.get(0)==DeviceCredentialPolicy.Failure.WRONG_AUTHENTICATOR&&notCredential.observations==0,"Biometric/unknown type cannot masquerade as system credential");
        for(DeviceCredentialPolicy.Failure error:new DeviceCredentialPolicy.Failure[]{DeviceCredentialPolicy.Failure.CANCELLED,DeviceCredentialPolicy.Failure.SYSTEM_ERROR}){
            Fixture failed=new Fixture();Sink result=new Sink();failed.policy.begin(failed.challenge(),result);failed.platform.callbacks.get(0).failed(error);
            failed.platform.success(0);check(result.errors.size()==1&&result.errors.get(0)==error&&result.observations==0,"System cancellation/error closes original attempt");
        }
        Fixture oldCallback=new Fixture();Sink a=new Sink();oldCallback.policy.begin(oldCallback.challenge(),a);oldCallback.policy.onStop();oldCallback.policy.onStart();
        Sink b=new Sink();oldCallback.policy.begin(oldCallback.challenge(),b);oldCallback.platform.success(0);
        check(b.observations==0&&b.errors.isEmpty(),"Old callback cannot finish replacement prompt");oldCallback.platform.success(1);check(b.observations==1,"Fresh callback finishes correct challenge");

        Fixture synchronous=new Fixture();synchronous.platform.synchronousSuccess=true;Sink sync=new Sink();synchronous.policy.begin(synchronous.challenge(),sync);
        check(sync.observations==1&&sync.errors.isEmpty()&&synchronous.platform.cancellations.get(0)==1,"Synchronous callback releases subsequently returned handle");
        Fixture launchFailure=new Fixture();launchFailure.platform.throwLaunch=true;Sink noLaunch=new Sink();launchFailure.policy.begin(launchFailure.challenge(),noLaunch);
        check(noLaunch.errors.get(0)==DeviceCredentialPolicy.Failure.SYSTEM_ERROR&&launchFailure.policy.takeObservation()==null,"Prompt launch exception never produces evidence");
        Fixture nullHandle=new Fixture();nullHandle.platform.returnNull=true;Sink noHandle=new Sink();nullHandle.policy.begin(nullHandle.challenge(),noHandle);
        check(noHandle.errors.get(0)==DeviceCredentialPolicy.Failure.SYSTEM_UNAVAILABLE,"Missing cancellation handle fails closed");
        Fixture reentrant=new Fixture();reentrant.platform.starting=()->reentrant.policy.onStop();Sink interrupted=new Sink();reentrant.policy.begin(reentrant.challenge(),interrupted);
        check(interrupted.observations==0&&interrupted.errors.size()==1&&reentrant.platform.cancellations.get(0)==1,"Lifecycle cancellation during prompt start releases late handle");
        Fixture throwsCancel=new Fixture();throwsCancel.platform.throwCancel=true;Sink cancelError=new Sink();throwsCancel.policy.begin(throwsCancel.challenge(),cancelError);throwsCancel.policy.cancel();
        check(cancelError.errors.size()==1&&throwsCancel.policy.takeObservation()==null,"Cancellation exception cannot leak a usable result");
        Fixture throwsListener=new Fixture();Sink listenerError=new Sink();listenerError.ready=()->{throw new IllegalStateException();};throwsListener.policy.begin(throwsListener.challenge(),listenerError);throwsListener.platform.success(0);
        check(throwsListener.policy.takeObservation()==null,"Throwing native observer discards its result");
        Fixture launchAfterSuccess=new Fixture();launchAfterSuccess.platform.synchronousSuccess=true;launchAfterSuccess.platform.throwAfterSuccess=true;
        launchAfterSuccess.policy.begin(launchAfterSuccess.challenge(),new Sink());check(launchAfterSuccess.policy.takeObservation()==null,"Ambiguous launch outcome discards observation");
        Fixture limits=new Fixture();for(int i=0;i<128;i++){limits.policy.begin(limits.challenge(),new Sink());limits.policy.cancel();}
        Sink overLimit=new Sink();check(!limits.policy.begin(limits.challenge(),overLimit)&&overLimit.errors.get(0)==DeviceCredentialPolicy.Failure.LOCAL_LIMIT,"Local replay cache cannot grow without bound");
        limits.time+=10001;check(limits.policy.begin(limits.challenge(),new Sink()),"Expired local replay entries release capacity without replaying an expired challenge");
        limits.policy.cancel();
        Fixture destroyed=new Fixture();destroyed.policy.close();destroyed.throwState=true;Sink dead=new Sink();check(!destroyed.policy.begin(destroyed.challenge(),dead)&&dead.errors.get(0)==DeviceCredentialPolicy.Failure.DESTROYED,"Destroyed flow never queries stale Activity context");
        System.out.println("W38 device credential policy checks passed: "+checked);
    }
}
