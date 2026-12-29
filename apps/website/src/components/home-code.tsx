// The homepage only needs a few token types for its fixed examples.
const tokens =
    /("[^"]*"|'[^']*'|`[^`]*`|\b(?:use|async|await|if|while|export|default|import|from|const|interface|string|let|new|return|fn|mut)\b|\b\d+\b)/g;

export function Highlight({ children }: { children: string }) {
    return (
        <code>
            {children.split('\n').map((line, index) => (
                <span className="tuki-code-line" key={index}>
                    {line.split(tokens).map((token, part) => {
                        if (part % 2 === 0) return token;

                        const literal = /^["'`\d]/.test(token);

                        return (
                            <span
                                key={part}
                                className={literal ? 'tuki-token-string' : 'tuki-token-keyword'}
                            >
                                {token}
                            </span>
                        );
                    })}
                    {'\n'}
                </span>
            ))}
        </code>
    );
}

export function ScriptWindow({ file, children }: { file: string; children: string }) {
    return (
        <div className="tuki-window tuki-script">
            <div className="tuki-titlebar">
                <span className="tuki-ts">TS</span> {file}
            </div>
            <pre>
                <Highlight>{children}</Highlight>
            </pre>
        </div>
    );
}
