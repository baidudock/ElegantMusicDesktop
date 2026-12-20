import { useTranslation } from "react-i18next";
import { toast } from "react-toastify";

import { shellUtil } from "@shared/utils/renderer";
import { decideExternalLink } from "@shared/utils/external-link.pure";

export default function A(
    props: React.DetailedHTMLProps<
        React.AnchorHTMLAttributes<HTMLAnchorElement>,
        HTMLAnchorElement
    >,
) {
    const { t } = useTranslation();

    return (
        <a
            {...props}
            href={"javascript:void(0);"}
            onClick={(...args) => {
                if (props.href) {
                    // 渲染层先预检一次：主进程也会校验（那才是唯一的强制点），
                    // 这里预检是为了被拦截时能给用户一个明确反馈，
                    // 否则「点了没反应」会让人以为应用卡住。
                    const decision = decideExternalLink(props.href);
                    if (!decision.ok) {
                        toast.error(t("common.link_not_allowed"));
                    } else {
                        shellUtil.openExternal(props.href);
                    }
                }
                props?.onClick?.(...args);
            }}
        ></a>
    );
}
