package io.github.drukoz.gtnhplanner.export.sections;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

import io.github.drukoz.gtnhplanner.export.ExportSection;

/**
 * The sections whose data one GregTech version may shape differently are optional: an API mismatch on another GTNH
 * version skips them (Exporter reports the missing class or member) instead of failing the export.
 */
class SectionOptionalityTest {

    @Test
    void apiSensitiveSectionsAreOptional() {
        assertTrue(new AssemblyLineSection().optional(), "recipesAssemblyLine");
        assertTrue(new CraftingSection().optional(), "recipesCrafting");
        assertTrue(new FurnaceSection().optional(), "recipesFurnace");
        assertTrue(new MaterialsSection().optional(), "materials");
        assertTrue(new WorldgenSection().optional(), "worldgen");
    }

    @Test
    void baseSectionsStayRequired() {
        assertRequired(new FluidsSection());
        assertRequired(new OreDictSection());
        assertRequired(new RecipeMapsSection());
        assertRequired(new MachinesSection());
    }

    private static void assertRequired(ExportSection section) {
        assertFalse(section.optional(), section.name());
    }
}
