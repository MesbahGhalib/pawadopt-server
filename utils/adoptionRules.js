const reviewing = Object.freeze(["pending", "screening", "interview"]);
const active = Object.freeze([...reviewing, "approved"]);
const transitions = {
  screen: { from: ["pending"], status: "screening" },
  interview: { from: reviewing, status: "interview" },
  approve: { from: reviewing, status: "approved", pet: "reserve" },
  reject: { from: active, status: "rejected" },
  handover: { from: ["approved"], status: "adopted", pet: "handover" },
};

const isReviewAction = (action) => Object.hasOwn(transitions, action);

function reviewTransition(action, status) {
  const transition = isReviewAction(action) && transitions[action];
  if (!transition || !transition.from.includes(status)) return null;
  return {
    status: transition.status,
    pet: action === "reject" && status === "approved" ? "release" : transition.pet,
  };
}

module.exports = { reviewing, active, isReviewAction, reviewTransition };
