import { hideModal, showModal } from "@/renderer/components/Modal";
import PluginTable from "./components/plugin-table";
import "./index.scss";
import { getUserPreference } from "@/renderer/utils/user-perference";
import { toast } from "react-toastify";
import A from "@/renderer/components/A";
import { Trans, useTranslation } from "react-i18next";
import { dialogUtil } from "@shared/utils/renderer";
import PluginManager from "@shared/plugin-manager/renderer";

export default function PluginManagerView() {
    const { t } = useTranslation();

    return (
        <div
            id="page-container"
            className="page-container plugin-manager-view-container"
        >
            <div className="header">
                {t("plugin_management_page.plugin_management")}
            </div>
            <div className="operation-area">
                <div className="left-part">
                    <div
                        role="button"
                        data-type="normalButton"
                        onClick={async () => {
                            try {
                                const result = await dialogUtil.showOpenDialog({
                                    title: t("plugin_management_page.choose_plugin"),
                                    buttonLabel: t("plugin_management_page.install"),
                                    filters: [
                                        {
                                            extensions: ["js", "json"],
                                            name: t("plugin_management_page.musicfree_plugin"),
                                        },
                                    ],
                                });
                                if (result.canceled) {
                                    return;
                                }
                                await PluginManager.installPluginFromLocal(result.filePaths[0]);
                                toast.success(t("plugin_management_page.install_successfully"));
                            } catch (e) {
                                toast.warn(
                                    `${t("plugin_management_page.install_failed")}: ${
                                        e.message ?? t("plugin_management_page.invalid_plugin")
                                    }`,
                                );
                            }
                        }}
                    >
                        {t("plugin_management_page.install_from_local_file")}
                    </div>
                    <div
                        role="button"
                        data-type="normalButton"
                        onClick={() => {
                            showModal("SimpleInputWithState", {
                                title: t("plugin_management_page.install_plugin_from_network"),
                                placeholder: t(
                                    "plugin_management_page.error_hint_plugin_should_end_with_js_or_json",
                                ),
                                okText: t("plugin_management_page.install"),
                                loadingText: t("plugin_management_page.installing"),
                                withLoading: true,
                                async onOk(text) {
                                    if (
                                        text.trim().endsWith(".json") ||
                    text.trim().endsWith(".js")
                                    ) {
                                        return PluginManager.installPluginFromRemote(text);
                                    } else {
                                        throw new Error(
                                            t(
                                                "plugin_management_page.error_hint_plugin_should_end_with_js_or_json",
                                            ),
                                        );
                                    }
                                },
                                onPromiseResolved(hash) {
                                    // 展示代码指纹：装进来的到底是什么，当场可核对
                                    toast.success(
                                        `${t("plugin_management_page.install_successfully")}${
                                            hash
                                                ? ` · SHA256 ${String(hash).slice(0, 12)}…`
                                                : ""
                                        }`,
                                    );
                                    hideModal();
                                    // 执行边界风险告知（2026-12-23）：只提示不阻断，
                                    // 见 docs/review-2026-12-16.md §1.1 与 escape-audit.pure.ts
                                    PluginManager.getLastInstallAudit()
                                        .then((audit) => {
                                            if (audit && audit.level !== "clean") {
                                                toast.warn(
                                                    t(
                                                        "plugin_management_page.escape_audit_warning",
                                                        {
                                                            rules: audit.findings
                                                                .map((f) => f.rule)
                                                                .join(", "),
                                                        },
                                                    ),
                                                );
                                            }
                                        })
                                        .catch(() => undefined);
                                },
                                onPromiseRejected(e) {
                                    toast.warn(
                                        `${t("plugin_management_page.install_failed")}: ${
                                            e.message ?? t("plugin_management_page.invalid_plugin")
                                        }`,
                                    );
                                },
                                hints: [
                                    <Trans
                                        i18nKey={"plugin_management_page.info_hint_install_plugin"}
                                        components={{
                                            a: <A href="https://musicfree.catcat.work"></A>,
                                        }}
                                    ></Trans>,
                                ],
                            });
                        }}
                    >
                        {t("plugin_management_page.install_plugin_from_network")}
                    </div>
                    {/* <div
            role="button"
            data-type="normalButton"
            onClick={() => {
              showModal("SimpleInputWithState", {
                title: "从网络安装插件",
                placeholder: "请输入插件源地址(链接以json或js结尾)",
                okText: "安装",
                loadingText: "安装中",
                withLoading: true,
                async onOk(text) {
                  if (
                    text.trim().endsWith(".json") ||
                    text.trim().endsWith(".js")
                  ) {
                    return ipcRendererInvoke("install-plugin-remote", text);
                  } else {
                    throw new Error("插件链接需要以json或者js结尾");
                  }
                },
                onPromiseResolved() {
                  toast.success("安装成功~");
                  hideModal();
                },
                onPromiseRejected(e) {
                  toast.warn(`安装失败: ${e.message ?? "无效插件"}`);
                },
                hints: [
                  "插件需要满足 ElegantMusic特定的插件协议，具体可在官方网站中查看",
                ],
              });
            }}
          >
            一键更新
          </div> */}
                </div>
                <div className="right-part">
                    <div
                        role="button"
                        data-type="normalButton"
                        onClick={() => {
                            showModal("PluginSubscription");
                        }}
                    >
                        {t("plugin_management_page.subscription_setting")}
                    </div>
                    <div
                        role="button"
                        data-type="normalButton"
                        onClick={async () => {
                            const subscription = getUserPreference("subscription");

                            if (subscription?.length) {
                                for (let i = 0; i < subscription.length; ++i) {
                                    await PluginManager.installPluginFromRemote(subscription[i].srcUrl);
                                }
                                toast.success(t("plugin_management_page.update_successfully"));
                            } else {
                                toast.warn(t("plugin_management_page.no_subscription"));
                            }
                        }}
                    >
                        {t("plugin_management_page.update_subscription")}
                    </div>
                </div>
            </div>
            <PluginTable></PluginTable>
        </div>
    );
}
