"""Narrow read-only readiness gate for the exact selected-source submit button."""
import time
from policy import GateError, action_index, control_matches, require

LABEL='核对源记录及历史映射'
ROLES=frozenset(('push-button',))
ACTIONS=('click','press','activate')


def source_proof():
    return {'sourceOptionExact':False,'sourceSelectionReadback':False,'submitFound':False,
            'submitShowing':False,'submitEnabled':False,'submitActionCount':0,
            'submitActionRecognized':False,'scrollAttempted':False,'submitAttempted':False,
            'submitActionAccepted':False,'observations':0}


def wait_source_submit(observe,reveal,invoke,proof,*,seconds=8,now=time.monotonic,pause=time.sleep):
    """Observe exact owned button AND re-proved selected source every poll.

    Caller has already performed its one allowed option selection. observe
    returns a freshly inspected unique owned button with its read-only state,
    or None; it must independently fail if the original selection changed.
    Only one scroll/reveal of the exact known control, and at most one invoke.
    """
    deadline=now()+seconds
    bound=None
    def read():
        nonlocal bound
        if proof['observations']>=48:raise GateError('profile_source_submit_observation_bound')
        proof['observations']+=1
        pair=observe()
        proof.update(submitFound=pair is not None,submitShowing=False,submitEnabled=False,submitActionCount=0,submitActionRecognized=False)
        if pair is None:
            if bound is not None:raise GateError('profile_source_submit_changed')
            return None
        node,c=pair
        require(control_matches(c,LABEL,ROLES),'profile_source_submit_changed')
        if bound is None:bound=node
        require(node==bound,'profile_source_submit_changed')
        proof.update(submitShowing=c.showing,submitEnabled=c.enabled,submitActionCount=len(c.actions))
        require(len(c.actions)<=12,'profile_source_submit_action_unconfirmed')
        if c.showing and c.enabled:
            if len(c.actions)!=1:raise GateError('profile_source_submit_action_unconfirmed')
            try:action_index(c,ACTIONS,allow_unnamed=True)
            except GateError:raise GateError('profile_source_submit_action_unconfirmed')
            proof['submitActionRecognized']=True
        return pair
    while now()<deadline:
        pair=read()
        if now()>=deadline:break
        if pair is not None and not proof['submitShowing'] and not proof['scrollAttempted']:
            proof['scrollAttempted']=True
            try:reveal(pair)
            except GateError:raise GateError('profile_source_submit_not_showing')
        elif pair is not None and proof['submitActionRecognized']:
            # Fresh independent selection/button observation, same object and
            # fixed action, with deadline checked again before a single click.
            final=read()
            require(now()<deadline and final is not None and proof['submitActionRecognized'] and final[1]==pair[1],
                    'profile_source_submit_changed')
            proof['submitAttempted']=True
            invoke(final)
            proof['submitActionAccepted']=True
            return
        remaining=deadline-now()
        if remaining>0:pause(min(.2,remaining))
    if not proof['submitFound']:raise GateError('profile_source_submit_not_found')
    if not proof['submitShowing']:raise GateError('profile_source_submit_not_showing')
    if not proof['submitEnabled']:raise GateError('profile_source_submit_not_enabled')
    if not proof['submitActionRecognized']:raise GateError('profile_source_submit_action_unconfirmed')
    raise GateError('profile_source_submit_timeout')
