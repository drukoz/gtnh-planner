package io.github.drukoz.gtnhplanner.export.nei;

import java.util.Locale;

/**
 * The {@code <ns>:<local>} id of a recipe handler (nei-format.ts): the namespace is the handler's mod id, the local
 * part its overlay identifier. Both are sanitized so the id of one pack is stable across dumps: lower case, every
 * character outside {@code [a-z0-9_]} turned into {@code '_'}.
 */
public final class NeiNamespace {

    /** Fallback namespace for a handler whose mod is unknown. */
    public static final String UNKNOWN = "unknown";

    private NeiNamespace() {}

    /** Lower-cased, every character outside {@code [a-z0-9_]} replaced by {@code '_'}; {@code null} → {@value #UNKNOWN}. */
    public static String sanitize(String name) {
        if (name == null) return UNKNOWN;
        String lower = name.toLowerCase(Locale.ROOT);
        StringBuilder s = new StringBuilder(lower.length());
        for (int i = 0; i < lower.length(); i++) {
            char c = lower.charAt(i);
            s.append((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' ? c : '_');
        }
        return s.length() == 0 ? UNKNOWN : s.toString();
    }

    /** {@code <ns>:<local>}: a null local falls back to the handler class's simple name. */
    public static String id(String modId, String overlayIdentifier, Class<?> handlerClass) {
        String local = overlayIdentifier;
        if (local == null || local.isEmpty()) local = handlerClass.getSimpleName();
        return sanitize(modId) + ":" + sanitize(local);
    }
}
