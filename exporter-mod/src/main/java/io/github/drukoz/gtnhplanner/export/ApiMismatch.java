package io.github.drukoz.gtnhplanner.export;

import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Set;

/**
 * Tells an API mismatch apart from an ordinary failure. The exporter compiles against one GT5-Unofficial version
 * (manifest field {@code builtAgainstGt}); a pack running another GregTech can lack a class, method or field a section
 * uses. The JVM reports that as a {@link LinkageError} — {@link NoClassDefFoundError}, {@link NoSuchMethodError},
 * {@link NoSuchFieldError}, {@link AbstractMethodError}, {@link IncompatibleClassChangeError} — thrown by the section
 * itself or wrapped as the cause of another throwable, e.g. an
 * {@link ExceptionInInitializerError}. {@link #describe(Throwable)} names the missing class or member for such a
 * throwable and returns {@code null} for every other one.
 */
public final class ApiMismatch {

    private ApiMismatch() {}

    /**
     * The class or member this throwable reports as missing from the running pack, or {@code null} if it is not (and
     * does not wrap) a {@link LinkageError}. The cause chain is searched innermost-last: the outermost LinkageError on
     * it names the symbol the JVM reported.
     */
    public static String describe(Throwable t) {
        Set<Throwable> seen = Collections.newSetFromMap(new IdentityHashMap<>());
        for (Throwable e = t; e != null && seen.add(e); e = e.getCause()) {
            if (e instanceof LinkageError) return symbolOf((LinkageError) e);
        }
        return null;
    }

    private static String symbolOf(LinkageError e) {
        String msg = e.getMessage();
        msg = msg == null ? "" : msg.trim();
        // HotSpot puts the missing name in the message: the class name, "class.method(desc)", the field name.
        if (e instanceof NoClassDefFoundError) return msg.isEmpty() ? "class" : "class " + msg.replace('/', '.');
        if (e instanceof NoSuchMethodError) return msg.isEmpty() ? "method" : "method " + msg;
        if (e instanceof NoSuchFieldError) return msg.isEmpty() ? "field" : "field " + msg;
        return msg.isEmpty() ? e.getClass().getName() : e.getClass().getName() + ": " + msg;
    }
}
