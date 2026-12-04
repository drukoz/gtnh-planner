package io.github.drukoz.gtnhplanner.export.nei;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class NeiNamespaceTest {

    @Test
    void lowerCasesTheModIdAndKeepsSafeCharacters() {
        assertEquals("notenoughitems", NeiNamespace.sanitize("NotEnoughItems"));
        assertEquals("gregtech", NeiNamespace.sanitize("gregtech"));
        assertEquals("gt2", NeiNamespace.sanitize("GT2"));
    }

    @Test
    void turnsEveryUnsafeCharacterIntoAnUnderscore() {
        assertEquals("gt5u", NeiNamespace.sanitize("GT5u"));
        assertEquals("gt_new_horizons", NeiNamespace.sanitize("GT New Horizons"));
        assertEquals("a_b_c", NeiNamespace.sanitize("A.B-C"));
        assertEquals("mod__x", NeiNamespace.sanitize("Mod!@x"));
        // every unsafe character becomes an underscore, a leading one included
        assertEquals("_spaced_", NeiNamespace.sanitize(" spaced "));
    }

    @Test
    void aMissingNameIsTheUnknownNamespace() {
        assertEquals("unknown", NeiNamespace.sanitize(null));
        assertEquals("unknown", NeiNamespace.sanitize(""));
    }

    @Test
    void buildsTheHandlerIdFromModAndOverlay() {
        String id = NeiNamespace.id("GregTech", "macerator", String.class);
        assertEquals("gregtech:macerator", id);
    }

    @Test
    void aHandlerWithoutAnOverlayFallsBackToItsClassName() {
        String id = NeiNamespace.id("minecraft", null, String.class);
        assertEquals("minecraft:string", id);
        assertEquals("minecraft:string", NeiNamespace.id("minecraft", "", String.class));
    }
}
