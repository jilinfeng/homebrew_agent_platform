export const budgetLimits = [
  ["runModelCalls", "单次运行模型调用"], ["runTokens", "单次运行 Token"], ["runToolCalls", "单次运行工具调用"],
  ["monthModelCalls", "每月模型调用"], ["monthTokens", "每月 Token"], ["monthToolCalls", "每月工具调用"],
];

export const budgetErrors = {
  runModelCallsExceeded: "达到单次运行模型调用上限",
  runTokensExceeded: "达到单次运行 Token 上限",
  runToolCallsExceeded: "达到单次运行工具调用上限",
  monthModelCallsExceeded: "达到工作区本月模型调用上限",
  monthTokensExceeded: "达到工作区本月 Token 上限",
  monthToolCallsExceeded: "达到工作区本月工具调用上限",
  usageOperationDuplicate: "该调用已有用量记录，请发起新的运行",
  usageUnavailable: "暂时无法核对用量预算",
};

export const budgetErrorsEn = {
  runModelCallsExceeded: "This run reached its model call limit",
  runTokensExceeded: "This run reached its token limit",
  runToolCallsExceeded: "This run reached its tool call limit",
  monthModelCallsExceeded: "This workspace reached its monthly model call limit",
  monthTokensExceeded: "This workspace reached its monthly token limit",
  monthToolCallsExceeded: "This workspace reached its monthly tool call limit",
  usageOperationDuplicate: "This call was already recorded. Start a new run to retry",
  usageUnavailable: "The usage budget could not be checked",
};

export const budgetLimitErrors = Object.keys(budgetErrors).filter((code) => code.endsWith("Exceeded"));
