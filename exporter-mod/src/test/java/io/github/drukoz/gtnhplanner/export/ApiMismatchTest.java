package io.github.drukoz.gtnhplanner.export;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import org.junit.jupiter.api.Test;

/** {@link ApiMismatch#describe(Throwable)} on the throwables a pack with another GregTech API produces. */
class ApiMismatchTest {

    @Test
    void missingClass() {
        assertEquals("class gregtech.api.enums.ItemList",
            ApiMismatch.describe(new NoClassDefFoundError("gregtech.api.enums.ItemList")));
        // the JVM also writes the internal name with slashes
        assertEquals("class gregtech.api.enums.ItemList",
            ApiMismatch.describe(new NoClassDefFoundError("gregtech/api/enums/ItemList")));
    }

    @Test
    void missingMethod() {
        assertEquals("method gregtech.api.util.GTRecipe.getPollutionPerSecond()I", ApiMismatch.describe(
            new NoSuchMethodError("gregtech.api.util.GTRecipe.getPollutionPerSecond()I")));
    }

    @Test
    void missingField() {
        assertEquals("field mPollutionPerSecond",
            ApiMismatch.describe(new NoSuchFieldError("mPollutionPerSecond")));
    }

    @Test
    void incompatibleClassChange() {
        assertEquals("java.lang.IncompatibleClassChangeError: gregtech.api.util.GTUtility",
            ApiMismatch.describe(new IncompatibleClassChangeError("gregtech.api.util.GTUtility")));
    }

    @Test
    void abstractMethod() {
        // HotSpot gives an AbstractMethodError no message: the error names itself
        assertEquals("java.lang.AbstractMethodError", ApiMismatch.describe(new AbstractMethodError()));
    }

    @Test
    void linkageErrorWithoutMessageIsStillDescribed() {
        assertEquals("class", ApiMismatch.describe(new NoClassDefFoundError()));
        assertEquals("method", ApiMismatch.describe(new NoSuchMethodError()));
        assertEquals("field", ApiMismatch.describe(new NoSuchFieldError()));
    }

    @Test
    void wrappedLinkageError() {
        NoClassDefFoundError inner = new NoClassDefFoundError("gregtech.api.recipe.RecipeMaps");
        assertEquals("class gregtech.api.recipe.RecipeMaps", ApiMismatch.describe(new RuntimeException("boom", inner)));
        // a static initializer that fails wraps its cause the way the JVM does
        ExceptionInInitializerError clinit = new ExceptionInInitializerError(new NoSuchMethodError("x.Y.z()V"));
        assertEquals("java.lang.ExceptionInInitializerError", ApiMismatch.describe(clinit));
        assertEquals("method x.Y.z()V", ApiMismatch.describe(clinit.getCause()));
        // two levels deep
        RuntimeException mid = new RuntimeException("mid", new NoClassDefFoundError("a.B"));
        assertEquals("class a.B", ApiMismatch.describe(new RuntimeException("outer", mid)));
    }

    @Test
    void ordinaryFailureIsNotAnApiMismatch() {
        assertNull(ApiMismatch.describe(new RuntimeException("boom")));
        assertNull(ApiMismatch.describe(new IllegalStateException("section x does not match this pack's API: y")));
        assertNull(ApiMismatch.describe(new RuntimeException("outer", new IllegalStateException("inner"))));
    }

    @Test
    void causeCycleTerminates() {
        RuntimeException a = new RuntimeException("a");
        RuntimeException b = new RuntimeException("b");
        a.initCause(b);
        b.initCause(a);
        assertNull(ApiMismatch.describe(a));
    }
}
